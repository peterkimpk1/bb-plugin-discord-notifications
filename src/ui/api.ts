import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { PluginRpcClient } from '@get-bb/plugin-sdk';
import type { RpcContract } from '../rpc.ts';

/** The pages talk to the server only through this client, so the demo can hand them an in-memory one. */
export type Api = Pick<PluginRpcClient<RpcContract>, 'call'>;
export const ApiContext = createContext<Api | null>(null);

export function useApi(): Api {
  const api = useContext(ApiContext);
  if (!api) throw new Error('ApiContext is missing');
  return api;
}

export function useLoad<T>(load: (api: Api) => Promise<T>): { data: T | null; error: string | null; reload: () => Promise<void>; set: (next: T) => void } {
  const api = useApi();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loader = useRef(load);
  loader.current = load;
  const reload = useCallback(async () => {
    try { setData(await loader.current(api)); setError(null); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }, [api]);
  useEffect(() => { void reload(); }, [reload]);
  return { data, error, reload, set: setData };
}
