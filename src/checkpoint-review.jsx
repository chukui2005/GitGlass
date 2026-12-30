import { memo, useEffect, useMemo, useState } from "react";
import { useI18n } from "./i18n.js";
import { TextComparison } from "./text-comparison.jsx";
import { checkpointGroups } from "./checkpoint-groups.js";
import { titleFor } from "./workbench-ui.jsx";
import { checkpointProblem } from "./checkpoint-labels.js";

function FileGroup({ group, active, onView, selected, onSelect, readOnly }) {
  const { t } = useI18n();
  const choices = group.files.filter(file => file.eligible).map(file => file.path);
  const checked = choices.filter(path => selected.has(path)).length;
  return (
    <section className="checkpoint-group">
      {group.files.length > 1 && <div className="checkpoint-group-name">
        <input type="checkbox" aria-label={t("选择这一组 {name}", group)} disabled={!choices.length || readOnly}
          checked={checked > 0 && checked === choices.length} ref={input => {
            if (input) input.indeterminate = checked > 0 && checked < choices.length;
          }} onChange={() => onSelect(choices)} />
        <bdi title={group.name}>{group.name}</bdi>
        <span>{group.files.length}</span>
      </div>}
      {group.files.map(file => (
        <div key={file.path} className="checkpoint-row" data-active={active === file.path || undefined}>
          <input type="checkbox" disabled={!file.eligible || readOnly} checked={selected.has(file.path)}
            aria-label={t("选择改动 {path}", file)} onChange={() => onSelect([file.path])} />
          <button type="button" aria-pressed={active === file.path} onClick={() => onView(file)}>
            <bdi dir="ltr">{file.path}</bdi>
            <small>
              <span data-kind={file.status}>{t(file.status === "limited" ? "仅列出" : titleFor[file.status])}</span>
              {file.previous && <span>{t("已有改动")}</span>}
              {file.staged && <span>{t("已暂存")}</span>}
            </small>
          </button>
        </div>
      ))}
    </section>
  );
}

const FileDetail = memo(function FileDetail({ api, file, reviewId }) {
  const { t } = useI18n();
  const [detail, setDetail] = useState(null);
  const limited = file.status === "limited";
  useEffect(() => {
    if (limited) return;
    let current = true;
    api.checkpointDetail(reviewId, file.path).catch(() => ({ ok: false })).then(result => {
      if (current) setDetail(result);
    });
    return () => { current = false; };
  }, [api, reviewId, file.path, limited]);
  function content() {
    if (file.collision) return <p>{t("文件和目录发生替换。为避免连带暂存其他改动，请在工作区单独检查。")}</p>;
    if (limited) return <p>{t("仅列出路径。二进制、链接、特殊文件、需要 Git 转换的文件以及超过 512 KiB 或 30,000 行的文本不参与分组暂存。")}</p>;
    if (!detail) return <p role="status">{t("正在读取差异…")}</p>;
    if (!detail.ok) return <p role="alert">{t(checkpointProblem(detail.reason))}</p>;
    if (!detail.blocks.length) return (
      <p>{t(detail.eolOnly ? "换行方式不同，文字内容相同。" : "没有不同的文本行，请核对文件状态和权限。")}</p>
    );
    return detail.blocks.map(block => (
      <div key={block.index} className="checkpoint-change">
        <code>{block.header}</code>
        <TextComparison before={block.before} after={block.after}
          left={file.status !== "added" && t("检查点")} right={file.status !== "deleted" && t("当前工作区")} />
      </div>
    ));
  }
  return (
    <section className="checkpoint-detail" aria-label={t("区间差异")} tabIndex={0}>
      <h3><bdi dir="ltr">{file.path}</bdi></h3>
      {file.previous && <p>{t("这个文件在任务前已有改动。为保留原有工作，请回到工作区逐行处理。")}</p>}
      {content()}
    </section>
  );
});

export default function CheckpointReview({ api, review, selected, onSelect, readOnly }) {
  const { t } = useI18n();
  const groups = useMemo(() => checkpointGroups(review.files), [review.files]);
  const [file, setFile] = useState(review.files[0]);
  if (!file) {
    return (
      <div className="checkpoint-intro" role="status">
        <h3>{t("检查点之后还没有新的文件变化")}</h3>
        <p>{t("可以关闭窗口继续工作。完成任务后，打开“审阅任务改动”查看差异。")}</p>
      </div>
    );
  }
  return (
    <div className="checkpoint-panes">
      <section className="checkpoint-list" aria-label={t("建议分组")}>
        <h3>{t("建议分组")}</h3>
        {groups.map(group => (
          <FileGroup key={group.name} group={group} selected={selected} active={file.path}
            onSelect={onSelect} onView={setFile} readOnly={readOnly} />
        ))}
      </section>
      <FileDetail key={file.path} api={api} file={file} reviewId={review.reviewId} />
    </div>
  );
}
