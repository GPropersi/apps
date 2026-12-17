// The deploy environment (port of config.py / config.go): validated, secrets read from their *_FILE paths.
//
// Every problem is reported, joined, naming the key and never the value. A `Config` prints with its secrets redacted.
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { inspect } from "node:util";

const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const IDENT_RE = /^[A-Za-z0-9_-]{1,63}$/;
export const PREFIX_RE =/^[A-Za-z0-9_-]{1,63}:$/;
const TEAM_RE = /^[a-z0-9-]+\.cloudflareaccess\.com$/;
const AUD_RE = /^[0-9a-f]{64}$/;
const DIGITS_RE = /^[0-9]+$/;

const REDACTED = "appplatform.Config{redacted}";

/** Thrown by load(); `problems` are "KEY problem" strings, never values. */
export class ConfigError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super("config: " + problems.join("; "));
    this.name = "ConfigError";
    this.problems = [...problems];
  }
}

export interface ConfigFields {
  dbHost: string;
  dbPort: number;
  dbName: string;
  dbUser: string;
  dbPassword: string;
  redisHost: string;
  redisPort: number;
  redisUser: string;
  redisPassword: string;
  redisKeyPrefix: string;
  jobsSecret: string;
  accessTeamDomain: string;
  accessAud: string;
}

/** Frozen; every way of printing it (inspect, JSON, string) shows the redaction marker and no value. */
export class Config implements ConfigFields {
  readonly dbHost: string;
  readonly dbPort: number;
  readonly dbName: string;
  readonly dbUser: string;
  readonly dbPassword: string;
  readonly redisHost: string;
  readonly redisPort: number;
  readonly redisUser: string;
  readonly redisPassword: string;
  readonly redisKeyPrefix: string;
  readonly jobsSecret: string;
  readonly accessTeamDomain: string;
  readonly accessAud: string;

  constructor(f: ConfigFields) {
    this.dbHost = f.dbHost;
    this.dbPort = f.dbPort;
    this.dbName = f.dbName;
    this.dbUser = f.dbUser;
    this.dbPassword = f.dbPassword;
    this.redisHost = f.redisHost;
    this.redisPort = f.redisPort;
    this.redisUser = f.redisUser;
    this.redisPassword = f.redisPassword;
    this.redisKeyPrefix = f.redisKeyPrefix;
    this.jobsSecret = f.jobsSecret;
    this.accessTeamDomain = f.accessTeamDomain;
    this.accessAud = f.accessAud;
    Object.freeze(this);
  }

  toJSON(): string {
    return REDACTED;
  }

  toString(): string {
    return REDACTED;
  }

  [inspect.custom](): string {
    return REDACTED;
  }
}

type Env = Record<string, string | undefined>;

/** Read the deploy environment. Any missing or invalid value throws ConfigError naming every bad key. */
export function load(env: Env = process.env): Config {
  const problems: string[] = [];
  const note = (key: string, problem: string): void => {
    problems.push(`${key} ${problem}`);
  };

  const text = (key: string, re: RegExp): string => {
    const v = env[key] ?? "";
    if (v === "") {
      note(key, "is missing");
      return "";
    }
    if (!re.test(v)) {
      note(key, "is invalid");
      return "";
    }
    return v;
  };

  const port = (key: string): number => {
    const v = env[key] ?? "";
    if (v === "") {
      note(key, "is missing");
      return 0;
    }
    if (!DIGITS_RE.test(v) || Number(v) < 1 || Number(v) > 65535) {
      note(key, "is invalid");
      return 0;
    }
    return Number(v);
  };

  const secret = (key: string): string => {
    const p = env[key] ?? "";
    if (p === "") {
      note(key, "is missing");
      return "";
    }
    if (!isAbsolute(p)) {
      note(key, "is not an absolute path");
      return "";
    }
    let value: string;
    try {
      value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(p));
    } catch {
      note(key, "names a file that cannot be read");
      return "";
    }
    if (value.endsWith("\n")) value = value.slice(0, -1);
    if (value === "") {
      note(key, "names an empty file");
      return "";
    }
    return value;
  };

  const cfg = new Config({
    dbHost: text("DB_HOST", HOST_RE),
    dbPort: port("DB_PORT"),
    dbName: text("DB_NAME", IDENT_RE),
    dbUser: text("DB_USER", IDENT_RE),
    dbPassword: secret("DB_PASSWORD_FILE"),
    redisHost: text("REDIS_HOST", HOST_RE),
    redisPort: port("REDIS_PORT"),
    redisUser: text("REDIS_USER", IDENT_RE),
    redisPassword: secret("REDIS_PASSWORD_FILE"),
    redisKeyPrefix: text("REDIS_KEY_PREFIX", PREFIX_RE),
    jobsSecret: secret("JOBS_SECRET_FILE"),
    accessTeamDomain: text("ACCESS_TEAM_DOMAIN", TEAM_RE),
    accessAud: text("ACCESS_AUD", AUD_RE),
  });
  if (problems.length > 0) throw new ConfigError(problems);
  return cfg;
}
