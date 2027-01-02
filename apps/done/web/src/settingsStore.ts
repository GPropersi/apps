// The account settings and their saves. App owns one store, so a save that outlives the Settings screen still lands.
// Per key: the confirmed value (what the server holds), the latest picked value (what the control shows while a save is
// pending or unsent), whether one save is in flight, whether a newer pick waits behind it, and whether the pick is waiting
// for sign-in. Each save sends only its own key, and applies only that key from the answer.
import { flushSync } from "react-dom";
import { getSettings, patchSettings } from "./api";
import type { CallResult, Settings, SettingsPatch } from "./api";
import { exportLimit, exportWindowMinutes } from "./caps";
import { downloadExport } from "./exportCsv";
import type { ExportOutcome } from "./exportCsv";

export const SETTING_KEYS = ["time_zone", "day_ends_at", "week_start", "tap_mode", "celebration", "haptics", "tile_look", "scheme"] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];
export type StatusKey = SettingKey | "export";
export type LoadState = "loading" | "ok" | "failed";
export type StatusLine = { text: string; err: boolean };

export const SAVED = "Saved.";
export const SAVE_FAILED = "Couldn't save. Try again.";
export const NOT_SAVED_YET = "Not saved yet. Sign in to save it.";
export const NOT_DOWNLOADED = "Not downloaded. Press Download CSV again.";
export const DOWNLOAD_FAILED = "Couldn't download. Try again.";

export function rateLimitedText(retryAfter: number | null): string {
  const head = `You can download ${exportLimit} times every ${exportWindowMinutes} minutes.`;
  if (retryAfter === null) {
    return `${head} Try again in a few minutes.`;
  }
  const n = Math.max(1, Math.ceil(retryAfter / 60));
  return `${head} Try again in ${n} ${n === 1 ? "minute" : "minutes"}.`;
}

export type StoreDeps = {
  // Re-render the screens: the store changed.
  emit: () => void;
  // A save or download was refused for sign-in; `started` is true when the person started it.
  session: (started: boolean) => void;
  // The person started a save or download (empties the account notice).
  noteStarted: () => void;
};

type KeyState = {
  // The latest picked value, while a save is pending or unsent (undefined otherwise).
  want: Settings[SettingKey] | undefined;
  busy: boolean;
  // A newer pick waits behind the save in flight.
  queued: boolean;
  // Refused for sign-in: sent once after the sign-in re-read succeeds with the same account.
  unsent: boolean;
  // An unknown outcome that a re-read could not settle: the next change is sent whatever its value.
  unknown: boolean;
};

type Line = StatusLine & { shown: boolean; keep: boolean };

function freshKeys(): Record<SettingKey, KeyState> {
  const out = {} as Record<SettingKey, KeyState>;
  for (const k of SETTING_KEYS) {
    out[k] = { want: undefined, busy: false, queued: false, unsent: false, unknown: false };
  }
  return out;
}

// A refusal is an answer the server gave and did not store; the rest may have been stored.
function isRefusal(res: CallResult<Settings>): boolean {
  return res.kind === "error" && !(res.status >= 200 && res.status < 300);
}

export type SettingsView = {
  load: LoadState;
  // What the controls show: the confirmed values with every pending or unsent pick on top. Null until loaded.
  values: Settings | null;
  // True while the server has not confirmed the time zone.
  isDefault: boolean;
  lines: Partial<Record<StatusKey, StatusLine>>;
  exportBusy: boolean;
  pick: <K extends SettingKey>(key: K, value: Settings[K]) => void;
  useZone: (zone: string) => void;
  download: () => void;
  // The Settings screen mounted / unmounted: outcomes shown are cleared on leaving, the rest show when next opened.
  open: () => void;
  close: () => void;
  // Reloads the settings (Try again).
  retry: () => void;
};

export class SettingsStore {
  gen = 0;
  confirmed: Settings | null = null;
  load: LoadState = "loading";
  private keys = freshKeys();
  private lines: Partial<Record<StatusKey, Line>> = {};
  private isOpen = false;
  private exportBusy = false;
  private exportRefused = false;
  private saves = 0;

  constructor(private readonly deps: StoreDeps) {}

  // How many times a saved or re-read value was applied: a load that started earlier can tell a save landed meanwhile.
  get saveCount(): number {
    return this.saves;
  }

  // The confirmed time zone (null until the settings are held).
  get zone(): string | null {
    return this.confirmed?.time_zone ?? null;
  }

  // The time zone's save is in flight.
  get zoneSaving(): boolean {
    return this.keys.time_zone.busy;
  }

  // The time zone's status line is an error and no save is in flight.
  get zoneFailed(): boolean {
    return !this.keys.time_zone.busy && this.lines.time_zone?.err === true;
  }

  setLoad(state: LoadState): void {
    this.load = state;
    this.deps.emit();
  }

  // A different account signed in: everything held, unsent or shown for the old one is gone; answers to requests started
  // under it are ignored.
  reset(): void {
    this.gen += 1;
    this.confirmed = null;
    this.load = "loading";
    this.keys = freshKeys();
    this.lines = {};
    this.exportBusy = false;
    this.exportRefused = false;
    this.deps.emit();
  }

  // A settings load answered: a key with a pending or unsent pick keeps its confirmed value.
  applyLoad(data: Settings): void {
    const old = this.confirmed;
    const next: Settings = { ...data };
    if (old !== null) {
      for (const k of SETTING_KEYS) {
        if (this.keys[k].want !== undefined) {
          (next as Record<SettingKey, unknown>)[k] = old[k];
        }
      }
      next.is_default = old.is_default && data.is_default;
    }
    this.confirmed = next;
    this.load = "ok";
    this.deps.emit();
  }

  values(): Settings | null {
    const c = this.confirmed;
    if (c === null) {
      return null;
    }
    const out: Settings = { ...c };
    for (const k of SETTING_KEYS) {
      const w = this.keys[k].want;
      if (w !== undefined) {
        (out as Record<SettingKey, unknown>)[k] = w;
      }
    }
    return out;
  }

  view(retry: () => void): SettingsView {
    const lines: Partial<Record<StatusKey, StatusLine>> = {};
    for (const [k, l] of Object.entries(this.lines) as [StatusKey, Line][]) {
      lines[k] = { text: l.text, err: l.err };
    }
    return {
      load: this.load,
      values: this.values(),
      isDefault: this.confirmed?.is_default ?? false,
      lines,
      exportBusy: this.exportBusy,
      pick: (k, v) => this.pick(k, v, false),
      useZone: (zone) => this.pick("time_zone", zone, true),
      download: () => void this.download(),
      open: () => this.open(),
      close: () => this.close(),
      retry,
    };
  }

  open(): void {
    this.isOpen = true;
    for (const l of Object.values(this.lines)) {
      if (l !== undefined) {
        l.shown = true;
      }
    }
  }

  close(): void {
    this.isOpen = false;
    let changed = false;
    for (const id of Object.keys(this.lines) as StatusKey[]) {
      const l = this.lines[id];
      if (l !== undefined && l.shown && !l.keep) {
        delete this.lines[id];
        changed = true;
      }
    }
    if (changed) {
      this.deps.emit();
    }
  }

  // Sets a status line. The old text is cleared first (and flushed) so a repeated identical message is announced again.
  private say(id: StatusKey, text: string, err: boolean, keep = false): void {
    if (text === SAVED) {
      for (const other of Object.keys(this.lines) as StatusKey[]) {
        if (other !== id && this.lines[other]?.text === SAVED) {
          delete this.lines[other];
        }
      }
    }
    delete this.lines[id];
    flushSync(() => this.deps.emit());
    this.lines[id] = { text, err, shown: this.isOpen, keep };
    this.deps.emit();
  }

  private clear(id: StatusKey): void {
    delete this.lines[id];
  }

  private applyKey(k: SettingKey, data: Settings): void {
    const c = this.confirmed;
    if (c === null) {
      return;
    }
    this.saves += 1;
    this.confirmed = { ...c, [k]: data[k], is_default: c.is_default && data.is_default };
  }

  pick<K extends SettingKey>(k: K, v: Settings[K], force: boolean): void {
    const c = this.confirmed;
    if (c === null) {
      return;
    }
    const s = this.keys[k];
    const latest = s.want !== undefined ? s.want : c[k];
    // A pick equal to the latest one sends nothing (a repair of an unknown outcome, and "Use <zone>", always send).
    if (!force && !s.unknown && v === latest) {
      return;
    }
    this.deps.noteStarted();
    this.clear(k);
    s.want = v;
    s.unknown = false;
    s.unsent = false;
    if (s.busy) {
      s.queued = true;
      this.deps.emit();
      return;
    }
    void this.send(k, true);
  }

  private async send(k: SettingKey, started: boolean): Promise<void> {
    const s = this.keys[k];
    const c = this.confirmed;
    const v = s.want;
    if (c === null || v === undefined) {
      s.busy = false;
      return;
    }
    const zoneConfirm = k === "time_zone" && c.is_default;
    const gen = this.gen;
    s.busy = true;
    s.queued = false;
    this.deps.emit();
    const res = await patchSettings({ [k]: v } as SettingsPatch);
    if (gen !== this.gen) {
      return;
    }
    await this.settle(k, v, zoneConfirm, res, started);
  }

  private async settle(k: SettingKey, v: unknown, zoneConfirm: boolean, res: CallResult<Settings>, started: boolean): Promise<void> {
    const s = this.keys[k];
    if (res.kind === "ok") {
      this.applyKey(k, res.data);
      s.busy = false;
      if (s.queued) {
        void this.send(k, true);
        return;
      }
      s.want = undefined;
      this.say(k, SAVED, false);
      return;
    }
    if (res.kind === "session") {
      this.refuseForSignIn(k, started);
      return;
    }
    if (s.queued) {
      void this.send(k, true);
      return;
    }
    if (isRefusal(res)) {
      s.busy = false;
      s.want = undefined;
      this.say(k, SAVE_FAILED, true);
      return;
    }
    await this.reread(k, v, zoneConfirm, started);
  }

  // The outcome is unknown (the server may hold the pick): ask it. The key stays busy, so a newer pick waits.
  private async reread(k: SettingKey, v: unknown, zoneConfirm: boolean, started: boolean): Promise<void> {
    const s = this.keys[k];
    const gen = this.gen;
    const res = await getSettings();
    if (gen !== this.gen) {
      return;
    }
    if (res.kind === "session") {
      this.refuseForSignIn(k, started);
      return;
    }
    if (res.kind === "ok") {
      this.applyKey(k, res.data);
      s.busy = false;
      if (s.queued) {
        void this.send(k, true);
        return;
      }
      s.want = undefined;
      // A zone save that was to confirm the zone only counts when the server now says it is confirmed.
      const good = res.data[k] === v && !(zoneConfirm && res.data.is_default);
      if (good) {
        this.say(k, SAVED, false);
      } else {
        this.say(k, SAVE_FAILED, true);
      }
      return;
    }
    if (s.queued) {
      void this.send(k, true);
      return;
    }
    s.busy = false;
    s.want = undefined;
    s.unknown = true;
    this.say(k, SAVE_FAILED, true);
  }

  // The pick stays on screen, marked unsent; it is sent once after the sign-in re-read succeeds with the same account.
  private refuseForSignIn(k: SettingKey, started: boolean): void {
    const s = this.keys[k];
    s.busy = false;
    s.queued = false;
    s.unsent = true;
    this.say(k, NOT_SAVED_YET, true, true);
    this.deps.session(started);
  }

  // The sign-in re-read succeeded with the same account: resend each unsent pick once, and say what a refused download did.
  resumeAfterSignIn(): void {
    for (const k of SETTING_KEYS) {
      const s = this.keys[k];
      if (s.unsent && !s.busy && s.want !== undefined) {
        s.unsent = false;
        this.clear(k);
        void this.send(k, false);
      }
    }
    if (this.exportRefused) {
      this.exportRefused = false;
      this.say("export", NOT_DOWNLOADED, true);
    }
  }

  async download(): Promise<void> {
    if (this.exportBusy) {
      return;
    }
    this.deps.noteStarted();
    this.clear("export");
    this.exportBusy = true;
    this.exportRefused = false;
    this.deps.emit();
    const gen = this.gen;
    const out: ExportOutcome = await downloadExport();
    if (gen !== this.gen) {
      return;
    }
    this.exportBusy = false;
    if (out.kind === "saved") {
      this.say("export", `Downloaded ${out.filename}.`, false);
    } else if (out.kind === "rate_limited") {
      this.say("export", rateLimitedText(out.retryAfter), true);
    } else if (out.kind === "session") {
      this.exportRefused = true;
      this.deps.emit();
      this.deps.session(true);
    } else {
      this.say("export", DOWNLOAD_FAILED, true);
    }
  }
}
