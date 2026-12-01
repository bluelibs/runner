import type OpenAI from "openai";

import { invalidQueryError } from "../errors";

export type StreamWriter = {
  write(chunk: string, signal: AbortSignal): Promise<void>;
};

export async function consumeMarkdownResponseStream(
  stream: AsyncIterable<OpenAI.Responses.ResponseStreamEvent>,
  writer: StreamWriter,
  signal: AbortSignal,
  reportResponse: (response: OpenAI.Responses.Response) => void,
): Promise<{
  model: string;
  usage: OpenAI.Responses.ResponseUsage | null;
}> {
  let finalResponse: OpenAI.Responses.Response | null = null;
  let wroteOutputText = false;

  for await (const event of stream) {
    if (event.type === "response.output_text.delta" && event.delta.length > 0) {
      signal.throwIfAborted();
      await writer.write(event.delta, signal);
      wroteOutputText ||= event.delta.trim().length > 0;
      continue;
    }

    if (
      event.type === "response.completed" ||
      event.type === "response.failed" ||
      event.type === "response.incomplete"
    ) {
      finalResponse = event.response;
      reportResponse(finalResponse);
      continue;
    }

    if (event.type === "error") {
      invalidQueryError.throw({ message: event.message });
    }
  }

  signal.throwIfAborted();
  if (!finalResponse) {
    throw invalidQueryError.new({
      message: "OpenAI streaming response ended without a final event.",
    });
  }

  if (finalResponse.error?.message) {
    invalidQueryError.throw({ message: finalResponse.error.message });
  }

  if (!wroteOutputText && !finalResponse.output_text?.trim()) {
    invalidQueryError.throw({
      message: "OpenAI returned an empty answer.",
    });
  }

  return {
    model: finalResponse.model,
    usage: finalResponse.usage ?? null,
  };
}
