import { restartMayCutThread } from "@t3tools/client-runtime/state/scheduled-update";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { environmentCatalog } from "~/connection/catalog";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { desktopUpdateStateAtom } from "~/state/desktopUpdate";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";
import { environmentThreadShells } from "~/state/threads";
import { canUpdateServer } from "../ServerUpdateAction";

/**
 * The server that stops when this app installs `version`, if it has threads to wait for. Null means
 * installing goes through the desktop bridge at once.
 */
export function localServerToWaitFor(version: string): EnvironmentId | null {
  const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  // A WSL backend stops with this app too, and this server cannot see its threads.
  if (
    environmentId === null ||
    window.desktopBridge?.getLocalEnvironmentBootstraps().length !== 1
  ) {
    return null;
  }
  const connection = AsyncResult.getOrElse(
    appAtomRegistry.get(environmentCatalog.stateAtom(environmentId)),
    () => null,
  );
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  const update = AsyncResult.getOrElse(appAtomRegistry.get(desktopUpdateStateAtom), () => null);
  return connection?.phase === "connected" &&
    config?.environment.capabilities.serverUpdateWaitsForWork === true &&
    canUpdateServer(appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId))) &&
    // The server refuses to retry a version that did not apply; only this app may.
    update?.notAppliedVersion !== version &&
    appAtomRegistry
      .get(environmentThreadShells.environmentThreadsAtom(environmentId))
      .some(restartMayCutThread)
    ? environmentId
    : null;
}
