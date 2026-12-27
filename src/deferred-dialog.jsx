import { useEffect, useState } from "react";
import { WorkspaceDialog } from "./workspace-tabs.jsx";
import { useI18n } from "./i18n.js";

// Import only on first open. Share in-flight reads across StrictMode mounts,
// cache successful imports, and release a rejected promise for an explicit retry.
export function deferredDialog(load) {
  let loaded;
  let pending;
  function request() {
    pending ??= Promise.resolve().then(load).then(component => {
      loaded = component;
      return component;
    }).finally(() => { pending = null; });
    return pending;
  }
  return function DeferredDialog(props) {
    const { t } = useI18n();
    const [Dialog, setDialog] = useState(() => loaded);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
      if (Dialog || failed) return;
      let active = true;
      request().then(component => {
        if (active) setDialog(() => component);
      }, () => {
        if (active) setFailed(true);
      });
      return () => { active = false; };
    }, [Dialog, failed]);

    if (Dialog) return <Dialog {...props} />;
    return (
      <WorkspaceDialog key={failed ? "error" : "loading"} title={failed ? t("无法打开面板") : t("正在打开面板…")}
        onClose={() => props.onClose()}>
        {failed && <>
          <p role="alert">{t("无法载入界面文件。请重试，或关闭面板回到工作区。")}</p>
          <div className="workspace-dialog-actions">
            <button type="button" className="secondary-button" onClick={() => props.onClose()}>{t("关闭")}</button>
            <button type="button" className="primary-button" data-initial-focus onClick={() => setFailed(false)}>{t("重试")}</button>
          </div>
        </>}
      </WorkspaceDialog>
    );
  };
}
