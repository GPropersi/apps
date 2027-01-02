// The one place a log write is sent and every possible answer is sorted: ok, pause (sign-in), transient (retry) or
// permanent (give up with a reason). Fail closed: anything unlisted is permanent "unknown", never transient or ok.

import { call, validateHomeWeek } from "./api";
import type { CallResult, HomeWeek } from "./api";

export type LogKind = "add" | "remove" | "delta" | "set_count" | "note";

export type LogOp = {
  v: 1;
  op_id: string;
  item_id: number;
  kind: LogKind;
  day: string;
  tapped_at: string;
  delta?: number;
  count?: number;
  note?: string | null;
};

// Mirrors logWriteJSON in internal/app/logs.go.
export type LogResponse = {
  v: number;
  op_id: string;
  day: string;
  done: boolean;
  count: number;
  applied_delta: number;
  day_total: number;
  note: string | null;
  week: HomeWeek | null;
  goal_reached: boolean;
  target_reached: boolean;
  milestone_reached: number | null;
  replayed: boolean;
};

export type PermanentCode =
  | "cross_site"
  | "invalid"
  | "op_expired"
  | "future_day"
  | "future_tapped_at"
  | "not_found"
  | "too_large"
  | "unsupported_media_type"
  | "unknown";

export type WriteResult =
  | { kind: "ok"; status: number; body: LogResponse }
  | { kind: "pause"; status: number | null }
  | { kind: "transient"; status: number | null; code: string | null; retryAfter: number | null }
  | { kind: "permanent"; status: number; code: PermanentCode; field: string | null };

export interface LogSender {
  send(op: LogOp): Promise<WriteResult>;
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

export function validateLogResponse(b: unknown): LogResponse | null {
  if (typeof b !== "object" || b === null || Array.isArray(b)) {
    return null;
  }
  const r = b as Record<string, unknown>;
  if (
    !isInt(r.v) ||
    typeof r.op_id !== "string" ||
    typeof r.day !== "string" ||
    typeof r.done !== "boolean" ||
    !isInt(r.count) ||
    !isInt(r.applied_delta) ||
    !isInt(r.day_total) ||
    !(r.note === null || typeof r.note === "string") ||
    typeof r.goal_reached !== "boolean" ||
    typeof r.target_reached !== "boolean" ||
    !(r.milestone_reached === null || isInt(r.milestone_reached)) ||
    typeof r.replayed !== "boolean"
  ) {
    return null;
  }
  let week: HomeWeek | null = null;
  if (r.week !== null) {
    week = validateHomeWeek(r.week);
    if (week === null) {
      return null;
    }
  }
  return {
    v: r.v,
    op_id: r.op_id,
    day: r.day,
    done: r.done,
    count: r.count,
    applied_delta: r.applied_delta,
    day_total: r.day_total,
    note: r.note,
    week,
    goal_reached: r.goal_reached,
    target_reached: r.target_reached,
    milestone_reached: r.milestone_reached,
    replayed: r.replayed,
  };
}

// call() returns the same `error` result for a 2xx whose body never parsed and a 2xx whose body failed validation;
// this records whether the validator ran, which tells the two apart.
export class RecordingValidator {
  ran = false;
  readonly validate = (b: unknown): LogResponse | null => {
    this.ran = true;
    return validateLogResponse(b);
  };
}

// The exact body: v, op_id, kind, day, tapped_at plus the one key of its kind. item_id is the path segment only.
export function serializeOp(op: LogOp): string {
  const body: Record<string, unknown> = { v: op.v, op_id: op.op_id, kind: op.kind, day: op.day, tapped_at: op.tapped_at };
  if (op.kind === "delta") {
    body.delta = op.delta;
  } else if (op.kind === "set_count") {
    body.count = op.count;
  } else if (op.kind === "note") {
    body.note = op.note;
  }
  return JSON.stringify(body);
}

const PERMANENT_400 = ["invalid", "op_expired", "future_day", "future_tapped_at"];

function permanent(status: number, code: PermanentCode, field: string | null): WriteResult {
  return { kind: "permanent", status, code, field };
}

export function classify(result: CallResult<LogResponse>, bodyRead: boolean): WriteResult {
  if (result.kind === "ok") {
    return { kind: "ok", status: result.status, body: result.data };
  }
  if (result.kind === "session") {
    return { kind: "pause", status: null };
  }
  if (result.kind === "unavailable") {
    return { kind: "transient", status: result.status, code: null, retryAfter: result.retryAfter };
  }
  const { status, code, field, retryAfter } = result;
  if (status === 401) {
    return { kind: "pause", status };
  }
  if (status === 408 || status === 425 || status === 429 || status >= 500) {
    return { kind: "transient", status, code, retryAfter };
  }
  if (status >= 200 && status < 300) {
    // Validator never ran: the body was broken or dropped, so the server may hold the write.
    return bodyRead ? permanent(status, "unknown", field) : { kind: "transient", status, code, retryAfter };
  }
  if (status === 403 && code === "cross_site") {
    return permanent(status, "cross_site", field);
  }
  if (status === 400 && code !== null && PERMANENT_400.includes(code)) {
    return permanent(status, code as PermanentCode, field);
  }
  if (status === 404 && code === "not_found") {
    return permanent(status, "not_found", field);
  }
  if (status === 413 && code === "too_large") {
    return permanent(status, "too_large", field);
  }
  if (status === 415 && code === "unsupported_media_type") {
    return permanent(status, "unsupported_media_type", field);
  }
  return permanent(status, "unknown", field);
}

export async function postLog(op: LogOp): Promise<WriteResult> {
  const recorder = new RecordingValidator();
  const result = await call<LogResponse>(
    `/api/items/${op.item_id}/logs`,
    { method: "POST", body: serializeOp(op) },
    recorder.validate,
  );
  return classify(result, recorder.ran);
}

export class HttpLogSender implements LogSender {
  send(op: LogOp): Promise<WriteResult> {
    return postLog(op);
  }
}

export const defaultLogSender: LogSender = new HttpLogSender();
