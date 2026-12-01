import { definePluginApp, useBbNavigate, useRpc } from '@get-bb/plugin-sdk/app';
import type { RpcContract } from './src/rpc.ts';
import { ApiContext } from './src/ui/api.ts';
import { IntakePage } from './src/ui/IntakePage.tsx';
import { ToastHost } from './src/ui/kit.tsx';

const PANEL = 'intake';

function IntakePanel({ subPath }: { subPath: string }) {
  const rpc = useRpc<RpcContract>();
  const nav = useBbNavigate();
  return (
    <ApiContext.Provider value={rpc}>
      <ToastHost>
        <IntakePage subPath={subPath} navigate={(path, replace) => nav.toPluginPanel(PANEL, { subPath: path, ...(replace ? { replace } : {}) })} />
      </ToastHost>
    </ApiContext.Provider>
  );
}

export default definePluginApp(app => {
  app.slots.navPanel({ id: PANEL, title: 'Discord intake', icon: 'MessagesSquare', path: PANEL, component: IntakePanel });
});
