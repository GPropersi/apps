import { useRef, useState } from "react";
import type { MutableRefObject } from "react";
import { deleteDateSendHour, putDateSendHour } from "./api";
import type { ApiResult, Failure } from "./api";
import type { Track } from "./DetailSections";
import { announce } from "./util";

type Op = { t: "put"; hour: number } | { t: "reset" };

// One write, answering the hour the server now holds (null after a reset).
async function write(id: number, op: Op): Promise<ApiResult<number | null>> {
  if (op.t === "put") {
    const res = await putDateSendHour(id, op.hour);
    return res.kind === "ok" ? { kind: "ok", data: res.data.send_hour } : res;
  }
  const res = await deleteDateSendHour(id);
  return res.kind === "ok" ? { kind: "ok", data: null } : res;
}

type DateHourWriterInput = {
  id: number;
  sendHour: number | null;
  passedRef: MutableRefObject<boolean>;
  track: Track;
  say: (message: string) => void;
  fail: (f: Failure) => string | null;
  // Adopt the server-confirmed hour (null = back to default) into the detail and the list row.
  onSaved: (sendHour: number | null) => void;
  // Move focus to the select (the Reset button unmounts as Custom flips to Default).
  focusSelect: () => void;
};

// The per-date send-hour latest-wins writer: hour changes and Reset share one writer (one request in flight, a new op
// replaces any queued one). While idle `shown` follows the saved `sendHour`; the optimistic value exists only while an
// op is queued or in flight. A failure drops the queued op, reverts to the last confirmed hour and sets `alert`
// (same as RuleQueue's failure path).
export function useDateHourWriter(input: DateHourWriterInput) {
  const { sendHour, passedRef } = input;
  const [opt, setOpt] = useState<{ hour: number | null } | null>(null);
  const [status, setStatus] = useState("");
  const [alert, setAlert] = useState("");
  const desired = useRef<Op | null>(null);
  const running = useRef(false);
  const confirmed = useRef<number | null>(sendHour);
  const propRef = useRef<number | null>(sendHour);
  propRef.current = sendHour;
  const live = useRef(input);
  live.current = input;

  async function run() {
    if (running.current) {
      return;
    }
    running.current = true;
    confirmed.current = propRef.current; // seeded at each idle-to-busy transition
    setAlert("");
    while (desired.current !== null) {
      const op = desired.current;
      desired.current = null;
      setStatus("Saving…");
      const { track: tr, id: did } = live.current;
      let res: ApiResult<number | null>;
      try {
        res = await tr(() => write(did, op));
      } catch {
        res = { kind: "generic" };
      }
      const cur = live.current;
      if (res.kind === "ok") {
        const value = res.data;
        confirmed.current = value;
        if (desired.current === null) {
          cur.onSaved(value);
          setOpt(null);
          if (!passedRef.current) {
            cur.say(value === null ? "Send hour for this date is back to default." : "Send hour for this date saved.");
          }
          if (value === null) {
            cur.focusSelect();
          }
        }
      } else {
        desired.current = null;
        if (confirmed.current !== propRef.current) {
          cur.onSaved(confirmed.current);
        }
        setOpt(null);
        const msg = cur.fail(res);
        if (msg !== null && !passedRef.current) {
          announce(setAlert, msg);
        }
        break;
      }
    }
    setStatus("");
    running.current = false;
  }

  // Queue a new hour (a number) or a reset to default (null).
  function submit(hour: number | null) {
    setOpt({ hour });
    if (hour === null) {
      live.current.focusSelect();
    }
    desired.current = hour === null ? { t: "reset" } : { t: "put", hour };
    void run();
  }

  return { shown: opt !== null ? opt.hour : sendHour, status, alert, submit };
}
