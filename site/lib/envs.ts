import raw from "../envs.json";

export type EnvInfo = {
  name: string;
  title: string;
  version: string;
  replay_schema: string;
  // e.g. "0.1.0"
  config: Record<string, unknown>;
  guide_md: string;
  house_bots: string[];
  viewer: string;
};

export function envs(): EnvInfo[] {
  return (raw as unknown as { envs: EnvInfo[] }).envs;
}

export function getEnv(name: string): EnvInfo {
  const e = envs().find((x) => x.name === name);
  if (!e) throw new Error(`unknown environment: ${name}`);
  return e;
}
