import { useEffect, useRef, useState } from 'react';
import { DownloadSimple, X } from '@phosphor-icons/react';
import { t } from './i18n.js';

export function useAppUpdates(api) {
  const [state, setState] = useState({ phase: 'loading', supported: false, automatic: true });
  const [open, setOpen] = useState(false);
  const [requestingInstall, setRequestingInstall] = useState(false);
  useEffect(() => {
    let disposed = false;
    let changed = false;
    const unsubscribe = window.gitglass.onUpdateState((next) => {
      changed = true;
      if (!disposed) setState(next);
    });
    window.gitglass.getUpdateState().then((next) => {
      if (!disposed && !changed) setState(next);
    }).catch(() => {
      if (!disposed) setState((previous) => ({ ...previous, phase: 'error', error: '无法读取更新状态，请重新启动应用后重试。' }));
    });
    return () => { disposed = true; unsubscribe(); };
  }, []);
  const invoke = async (action, ...args) => {
    try { return await api[action](...args); }
    catch {
      setState((previous) => ({ ...previous, error: '更新请求失败，请稍后重试。' }));
      return { ok: false };
    }
  };
  const install = async (session) => {
    if (requestingInstall) return;
    setRequestingInstall(true);
    const result = await invoke('installUpdate', session);
    if (!result?.ok) setRequestingInstall(false);
  };
  return { state, open, setOpen, invoke, install, installing: requestingInstall || state.phase === 'installing' };
}

export function UpdateButton({ updates, disabled }) {
  const ready = updates.state.phase === 'ready';
  // dbx 顶栏语义：平时是一颗 30×30 的纯图标按钮（检查更新），只有真的下载完成、等待重启时
  // 才展开成黑底白字的「更新」主按钮——既对齐 dbx，也把顶栏宽度还给其它动作。
  const label = ready ? t('更新') : t('检查更新');
  return <button type="button" className={`${ready ? 'primary-button' : 'icon-button'} update-trigger`} aria-label={ready ? t('更新已就绪') : t('检查更新')} title={ready ? t('GitGlass {version} 已就绪，点击更新', { version: updates.state.latestVersion }) : t('检查更新')} aria-haspopup="dialog" disabled={disabled} onClick={() => updates.setOpen(true)}>
    <DownloadSimple size={15} aria-hidden="true" />
    {ready && <span className="top-action-label">{label}</span>}
    {ready && <span className="update-dot" aria-hidden="true" />}
  </button>;
}

function notesText(notes) {
  if (!notes) return '';
  return /<[^>]+>/.test(notes) ? new DOMParser().parseFromString(notes, 'text/html').body.textContent : notes;
}

function UpdateRecoveryWarning({ problem, clearRecovery }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const clear = async () => {
    setBusy(true);
    setFailed(!await clearRecovery());
    setBusy(false);
    setConfirm(false);
  };
  return <div className="update-recovery">
    <p role="alert" className="update-warning">{t(problem.message)}</p>
    {problem.canClear && (confirm ? <>
      <p>{t('此操作会永久删除更新前单独保存的草稿，保留当前窗口和普通会话。')}</p>
      <button type="button" disabled={busy} className="secondary-action" onClick={() => setConfirm(false)}>{t('取消')}</button>
      <button type="button" disabled={busy} className="secondary-action" onClick={clear}>{t('确认删除更新草稿')}</button>
    </> : <button type="button" className="secondary-action" onClick={() => setConfirm(true)}>{t('清除更新恢复记录…')}</button>)}
    {failed && <p role="alert" className="update-error">{t('无法清除更新记录，请检查文件权限后重试。')}</p>}
  </div>;
}

export function UpdateDialog({ updates, blockedReason, draftWarning, hasDraft, problem, clearRecovery, onInstall }) {
  const ref = useRef(null);
  const { state, installing } = updates;
  useEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    return () => { if (dialog.open) dialog.close(); };
  }, []);
  const close = () => { if (!installing) updates.setOpen(false); };
  const working = ['loading', 'checking', 'downloading', 'installing'].includes(state.phase) || installing;
  const status = installing ? t('正在保存草稿并准备重启…') : t({
    loading: '正在读取更新状态…',
    idle: '检查是否有新版本。',
    checking: '正在检查更新…',
    current: '当前已是最新版本。',
    available: '发现新版本，可以开始下载。',
    downloading: '正在下载更新，关闭此面板后仍会继续。',
    ready: '更新已下载并校验，准备好后即可重启更新。',
    unsupported: state.reason,
    error: '暂时无法完成更新，可以稍后重试。',
  }[state.phase] || '');
  return <dialog ref={ref} className="update-dialog" aria-labelledby="update-title" onCancel={(event) => { event.preventDefault(); close(); }} onClick={(event) => { if (event.target === ref.current) close(); }} onKeyDown={(event) => event.stopPropagation()}>
    <div className="update-heading">
      <div><span>GitGlass</span><h2 id="update-title">{t('软件更新')}</h2></div>
      <button type="button" className="icon-button" aria-label={t('关闭软件更新')} title={t('关闭（Esc）')} disabled={installing} onClick={close} autoFocus><X size={17} /></button>
    </div>
    <div className="update-body">
      <div className="update-version"><strong>{t('当前版本 {version}', { version: state.currentVersion || '—' })}</strong><span>{state.channel === 'beta' ? t('Beta 通道') : t('正式版通道')}</span></div>
      {state.latestVersion && <p className="update-latest">{t('新版本 {version}', { version: state.latestVersion })}</p>}
      <p className="update-status" role="status" aria-live="polite">{status}</p>
      {state.phase === 'downloading' && <div className="update-progress"><progress max="100" value={state.progress ?? 0} aria-label={t('更新下载进度')} /><span>{Math.floor(state.progress || 0)}%</span></div>}
      {state.notes && <details className="update-notes" open><summary>{t('更新说明')}</summary><pre>{notesText(state.notes)}</pre></details>}
      {state.error && <p className="update-error" role="alert">{t(state.error)}</p>}
      {blockedReason && state.phase === 'ready' && <p className="update-warning">{t(blockedReason)}</p>}
      {problem && <UpdateRecoveryWarning problem={problem} clearRecovery={clearRecovery} />}
      {hasDraft && state.phase === 'ready' && <p>{t('确认更新后，当前草稿会由 Windows 账户保护并临时保存在本机。原仓库恢复后将清除这份副本。')}</p>}
      {draftWarning && state.phase === 'ready' && <p className="update-warning">{t('其他标签的草稿可能在重启后丢失。请先备份，或打开对应标签并启用受保护的草稿恢复。')}</p>}
      {state.supported && <label className="update-preference"><input type="checkbox" checked={state.automatic} disabled={installing} onChange={(event) => updates.invoke('setAutomaticUpdates', event.target.checked)} /><span>{t('自动检查并在后台下载更新')}<small>{t('下载完成后提醒；仅在你点击时重启安装。')}</small></span></label>}
    </div>
    <div className="update-footer">
      <button type="button" className="secondary-action" disabled={installing} onClick={close}>{state.phase === 'ready' ? t('稍后') : t('关闭')}</button>
      {state.supported && <button type="button" className="secondary-action" disabled={working} onClick={() => updates.invoke('checkForUpdates')}>{t('检查更新')}</button>}
      {state.supported && ['available', 'error'].includes(state.phase) && state.latestVersion && <button type="button" className="primary-action" disabled={working} onClick={() => updates.invoke('downloadUpdate')}>{t('下载更新')}</button>}
      {(state.phase === 'ready' || installing) && <button type="button" className="primary-action" disabled={installing || Boolean(blockedReason || problem)} onClick={onInstall}>{installing ? t('正在准备…') : t('重启并更新')}</button>}
    </div>
  </dialog>;
}
