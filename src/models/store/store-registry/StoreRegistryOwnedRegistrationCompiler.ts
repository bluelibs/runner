import {
  IResource,
  IResourceWithConfig,
  RegisterableItem,
} from "../../../defs";
import type { RunnerMode } from "../../../types/runner";
import { VisibilityTracker } from "../../VisibilityTracker";
import { CanonicalIdCompiler } from "./CanonicalIdCompiler";
import { createOwnerScope, type OwnerScope } from "./OwnerScope";
import { RegisterableKind, resolveRegisterableKind } from "./registerableKind";
import { StoreRegistryDefinitionCloner } from "./StoreRegistryDefinitionCloner";
import type { StoreRegistryAliasResolver } from "./StoreRegistryWriter.types";

type StoreGenericItemHandler = (item: RegisterableItem) => void;

type CompiledOwnedItem = {
  originalItem: RegisterableItem;
  compiledItem: RegisterableItem;
};

export class StoreRegistryOwnedRegistrationCompiler {
  constructor(
    private readonly canonicalIdCompiler: CanonicalIdCompiler,
    private readonly aliasResolver: StoreRegistryAliasResolver,
    private readonly visibilityTracker: VisibilityTracker,
    private readonly definitionCloner: StoreRegistryDefinitionCloner,
  ) {}

  computeRegistrationDeeply<_C>(
    element: IResource<_C>,
    config: _C | undefined,
    runtimeMode: RunnerMode | undefined,
    storeGenericItem: StoreGenericItemHandler,
  ): void {
    const items = this.resolveRegistrationItems(element, config, runtimeMode);

    const ownerScope = createOwnerScope(element.id);
    const scopedItems = items.map((item) =>
      this.compileOwnedItem(ownerScope, item),
    );

    // Registration is fail-fast: a throw here aborts the whole build and the
    // partially-populated registry is discarded, so there is nothing to roll
    // back. Keeping it simple avoids a half-correct (visibility-only) rollback.
    for (const { originalItem, compiledItem } of scopedItems) {
      this.visibilityTracker.recordOwnership(element.id, compiledItem);
      storeGenericItem(compiledItem);
      this.registerCompiledItemAliases(originalItem, compiledItem);
    }
  }

  /**
   * Resolves a function-based `register` declaration into its runtime array
   * without registering the resource's children again.
   */
  normalizeRegistration<_C>(
    element: IResource<_C>,
    config: _C | undefined,
    runtimeMode: RunnerMode | undefined,
  ): void {
    this.resolveRegistrationItems(element, config, runtimeMode);
  }

  computeCanonicalId(
    ownerResourceId: string,
    ownerUsesFrameworkRootIds: boolean,
    kind: Exclude<RegisterableKind, RegisterableKind.ResourceWithConfig>,
    currentId: string,
  ): string {
    const ownerScope = createOwnerScope(ownerResourceId);
    return this.canonicalIdCompiler.compute(
      {
        ...ownerScope,
        usesFrameworkRootIds: ownerUsesFrameworkRootIds,
      },
      kind,
      currentId,
    );
  }

  compileOwnedDefinition(
    ownerResourceId: string,
    ownerUsesFrameworkRootIds: boolean,
    item: RegisterableItem,
    kind: Exclude<RegisterableKind, RegisterableKind.ResourceWithConfig>,
  ): RegisterableItem {
    const ownerScope = createOwnerScope(ownerResourceId);
    return this.compileOwnedDefinitionWithScope(
      {
        ...ownerScope,
        usesFrameworkRootIds: ownerUsesFrameworkRootIds,
      },
      item,
      kind,
    );
  }

  resolveRegisterableId(item: RegisterableItem): string | undefined {
    if (item === null || item === undefined) {
      return undefined;
    }

    if (resolveRegisterableKind(item) === RegisterableKind.ResourceWithConfig) {
      return (item as IResourceWithConfig<any, any, any>).resource.id;
    }

    if (typeof item === "object" && "id" in item) {
      return (item as { id: string }).id;
    }

    return undefined;
  }

  private assignNormalizedRegisterEntries<_C>(
    element: IResource<_C>,
    items: RegisterableItem[],
  ): void {
    const descriptor = Object.getOwnPropertyDescriptor(element, "register");

    if (descriptor && descriptor.writable === false) {
      return;
    }

    element.register = items;
  }

  private resolveRegistrationItems<_C>(
    element: IResource<_C>,
    config: _C | undefined,
    runtimeMode: RunnerMode | undefined,
  ): RegisterableItem[] {
    const registerEntries =
      typeof element.register === "function"
        ? element.register(config as _C, runtimeMode as RunnerMode)
        : element.register;
    const items = registerEntries ?? [];
    this.assignNormalizedRegisterEntries(element, items);
    return items;
  }

  private registerCompiledItemAliases(
    originalItem: RegisterableItem,
    compiledItem: RegisterableItem,
  ): void {
    const kind = resolveRegisterableKind(originalItem);
    if (!kind) {
      return;
    }

    if (kind === RegisterableKind.ResourceWithConfig) {
      const withConfig = originalItem as IResourceWithConfig<any, any, any>;
      const compiledWithConfig = compiledItem as IResourceWithConfig<
        any,
        any,
        any
      >;

      this.aliasResolver.registerDefinitionAlias(
        originalItem,
        compiledWithConfig.id,
      );
      this.aliasResolver.registerDefinitionAlias(
        withConfig.resource,
        compiledWithConfig.id,
      );
      this.aliasResolver.registerDefinitionAlias(
        compiledWithConfig,
        compiledWithConfig.id,
      );
      this.aliasResolver.registerDefinitionAlias(
        compiledWithConfig.resource,
        compiledWithConfig.id,
      );
      return;
    }

    const resolvedId = this.resolveRegisterableId(compiledItem);
    if (!resolvedId) {
      return;
    }

    this.aliasResolver.registerDefinitionAlias(originalItem, resolvedId);
    this.aliasResolver.registerDefinitionAlias(compiledItem, resolvedId);
  }

  private compileOwnedItem(
    ownerScope: OwnerScope,
    item: RegisterableItem,
  ): CompiledOwnedItem {
    const kind = resolveRegisterableKind(item);
    if (!kind) {
      return {
        originalItem: item,
        compiledItem: item,
      };
    }

    if (kind === RegisterableKind.ResourceWithConfig) {
      const withConfig = item as IResourceWithConfig<any, any, any>;
      const compiledResource = this.compileOwnedDefinitionWithScope(
        ownerScope,
        withConfig.resource as RegisterableItem,
        RegisterableKind.Resource,
      ) as IResource<any, any, any>;
      const compiledWithConfig = this.definitionCloner.cloneWithId(
        withConfig as IResourceWithConfig<any, any, any> & { id: string },
        compiledResource.id,
      ) as IResourceWithConfig<any, any, any>;
      compiledWithConfig.resource = compiledResource;
      return {
        originalItem: item,
        compiledItem: compiledWithConfig,
      };
    }

    const compiled = this.compileOwnedDefinitionWithScope(
      ownerScope,
      item,
      kind,
    );
    return {
      originalItem: item,
      compiledItem: compiled,
    };
  }

  private compileOwnedDefinitionWithScope(
    ownerScope: OwnerScope,
    item: RegisterableItem,
    kind: Exclude<RegisterableKind, RegisterableKind.ResourceWithConfig>,
  ): RegisterableItem {
    const currentId = item.id;
    const nextId = this.canonicalIdCompiler.compute(
      ownerScope,
      kind,
      currentId,
    );
    if (nextId === currentId) {
      return item;
    }

    return this.definitionCloner.cloneWithId(
      item as RegisterableItem & { id: string },
      nextId,
    );
  }
}
