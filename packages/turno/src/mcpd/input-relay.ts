import { createHash, randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import {
  CreateMessageRequestParamsSchema,
  CreateMessageResultSchema,
  CreateMessageResultWithToolsSchema,
  ElicitRequestFormParamsSchema,
  ElicitResultSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { ErrorCode, type Id, type Outcome, rpcError } from "./jsonrpc.js";

type Json = Record<string, unknown>;
type Reply = (outcome: Outcome) => void;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

interface Input {
  token: string;
  params: Json;
  method: string;
  deadline: number;
  release: (outcome: Outcome) => void;
  cancelled: boolean;
  stop: () => void;
}

function toolDigest(params: Json): string {
  const args = JSON.stringify([params.name, params.arguments ?? {}], (_key, value) =>
    isObject(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  );
  return createHash("sha256").update(args).digest("hex");
}

function requestedParams(method: string, params: Json | undefined, caps: Json): Json | undefined {
  const { _meta, elicitationId: _id, ...request } = params ?? {};
  if (method === "elicitation/create") {
    const c = caps.elicitation;
    if (isObject(c) && (Object.keys(c).length === 0 || isObject(c.form))) {
      const form = ElicitRequestFormParamsSchema.safeParse(request);
      if (form.success) return { ...form.data, mode: "form" };
    }
  }
  if (method === "sampling/createMessage" && isObject(caps.sampling)) {
    const sample = CreateMessageRequestParamsSchema.safeParse(request);
    if (!sample.success) return undefined;
    if ((sample.data.tools || sample.data.toolChoice) && !isObject(caps.sampling.tools)) return undefined;
    if (sample.data.includeContext && sample.data.includeContext !== "none" && !isObject(caps.sampling.context))
      return undefined;
    return sample.data;
  }
  return undefined;
}

/** A single upstream tool call can outlive the HTTP response that asked the client for input. */
export class InputRelay {
  asked = false;
  private readonly digest: string;
  private pending?: Input;
  private final?: Outcome;

  constructor(
    params: Json,
    private caps: Json,
    private readonly tokens: Map<string, InputRelay>,
    private readonly timeoutMs: number,
    private id: Id,
    private reply: Reply,
    private readonly open: (res: ServerResponse, id: Id, meta: Json) => Reply,
    private readonly cancelCall: () => void,
  ) {
    this.digest = toolDigest(params);
  }

  request(method: string, params: Json | undefined, signal?: AbortSignal): Promise<Outcome> {
    const request = requestedParams(method, params, this.caps);
    if (!request) return Promise.resolve(rpcError(ErrorCode.MethodNotFound, "The client does not support this input."));
    if (this.pending)
      return Promise.resolve(rpcError(ErrorCode.Ambiguous, "The tool call is already waiting for input."));
    if (signal?.aborted)
      return Promise.resolve(rpcError(ErrorCode.RequestCancelled, "The server cancelled the input."));
    const token = randomBytes(16).toString("hex");
    return new Promise((release) => {
      const timer = setTimeout(() => this.expire(), this.timeoutMs);
      const input: Input = {
        token,
        method,
        params: request,
        deadline: Date.now() + this.timeoutMs,
        release,
        cancelled: false,
        stop: () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", cancelled);
          this.tokens.delete(token);
          this.pending = undefined;
        },
      };
      const cancelled = () => {
        input.cancelled = true;
        release(rpcError(ErrorCode.RequestCancelled, "The server cancelled the input."));
      };
      signal?.addEventListener("abort", cancelled, { once: true });
      this.pending = input;
      this.asked = true;
      this.tokens.set(token, this);
      this.reply(this.prompt(input));
    });
  }

  private prompt(input: Input): Outcome {
    return {
      result: {
        resultType: "input_required",
        requestState: input.token,
        inputRequests: { input: { method: input.method, params: input.params } },
      },
    };
  }

  /** Validate a retry before replacing the response or consuming the token. */
  resume(res: ServerResponse, id: Id, params: Json, meta: Json, caps: Json): Outcome | undefined {
    const input = this.pending;
    if (
      !input ||
      input.token !== params.requestState ||
      input.deadline <= Date.now() ||
      id === this.id ||
      this.digest !== toolDigest(params)
    )
      return rpcError(ErrorCode.InvalidParams, "Input state is invalid for this tool call.");
    if (this.final || input.cancelled) {
      this.attach(input, res, id, meta, caps);
      return undefined;
    }
    if (params.inputResponses !== undefined && !isObject(params.inputResponses))
      return rpcError(ErrorCode.InvalidParams, "Invalid responses to the input request.");
    const response = isObject(params.inputResponses) ? params.inputResponses.input : undefined;
    if (response === undefined) {
      if (!requestedParams(input.method, input.params, caps))
        return rpcError(ErrorCode.InvalidParams, "The client does not support the pending input.");
      this.id = id;
      return this.prompt(input);
    }
    const schema =
      input.method === "elicitation/create"
        ? ElicitResultSchema
        : input.params.tools || input.params.toolChoice
          ? CreateMessageResultWithToolsSchema
          : CreateMessageResultSchema;
    const parsed = schema.safeParse(response);
    if (!parsed.success) return rpcError(ErrorCode.InvalidParams, "Invalid response to the input request.");
    this.attach(input, res, id, meta, caps);
    input.release({ result: parsed.data });
    return undefined;
  }

  private attach(input: Input, res: ServerResponse, id: Id, meta: Json, caps: Json): void {
    input.stop();
    this.id = id;
    this.caps = caps;
    this.reply = this.open(res, id, meta);
    if (this.final) this.reply(this.final);
  }

  finish(outcome: Outcome): void {
    if (this.pending) this.final = outcome;
    else this.reply(outcome);
  }

  expire(): void {
    const input = this.pending;
    if (!input) return;
    input.stop();
    input.release(rpcError(ErrorCode.RequestTimeout, "The client did not answer the input request."));
    this.cancelCall();
  }
}
