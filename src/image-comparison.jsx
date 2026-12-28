import { useEffect, useRef, useState } from "react";
import { ArrowsLeftRight } from "@phosphor-icons/react";
import { WorkspaceDialog } from "./workspace-tabs.jsx";
import { useI18n } from "./i18n.js";
import "./image-comparison.css";

export const isImagePath = path => typeof path === "string" && /\.(?:png|jpe?g)$/i.test(path);

const invalid = "无法显示这张图片。请选择有效的静态 PNG 或 JPEG 文件。";
const unavailable = "无法安全读取图片。请检查文件类型、链接及当前版本后重试。";
const sources = {
  commit: ["第一父提交", "所选提交"],
  staged: ["当前提交", "暂存区"],
  unstaged: ["暂存区", "工作区"],
};

function Side({ label, image, dimensions }) {
  const { t } = useI18n();
  const size = dimensions || image;
  return (
    <div className="image-side">
      <strong>{t(label)}</strong>
      <span>{image
        ? <>{size.width} × {size.height} · {(image.size / 1024).toFixed(1)} KiB</>
        : t("此版本无图片")}</span>
    </div>
  );
}

// Both raster origins stay fixed at the top left. Compare the decoded RGBA
// values at native resolution so a one-pixel edit survives downscaling.
function highlight(canvas, before, after) {
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const { width, height } = canvas;
  const pixels = image => {
    context.clearRect(0, 0, width, height);
    context.drawImage(image, 0, 0);
    return context.getImageData(0, 0, width, height);
  };
  const left = pixels(before).data;
  const result = pixels(after);
  const right = result.data;
  let changed = 0;
  for (let i = 0; i < left.length; i += 4) {
    if (left[i] === right[i] && left[i + 1] === right[i + 1] &&
        left[i + 2] === right[i + 2] && left[i + 3] === right[i + 3]) {
      right[i + 3] = Math.round(right[i + 3] * 0.26);
    } else {
      right[i] = 236;
      right[i + 1] = 45;
      right[i + 2] = 113;
      right[i + 3] = 255;
      changed++;
    }
  }
  context.putImageData(result, 0, 0);
  return changed;
}

function Picture({ before, after, area }) {
  const { t } = useI18n();
  const left = useRef(null);
  const right = useRef(null);
  const divider = useRef(null);
  const canvas = useRef(null);
  const [position, setPosition] = useState(50);
  const [marked, setMarked] = useState(false);
  const [count, setCount] = useState(null);
  const [loaded, setLoaded] = useState({});
  const [error, setError] = useState(false);
  const [from, to] = sources[area];
  const both = Boolean(before && after);
  const ready = (!before || loaded.before) && (!after || loaded.after);
  const width = Math.max((loaded.before || before)?.width || 0, (loaded.after || after)?.width || 0);
  const height = Math.max((loaded.before || before)?.height || 0, (loaded.after || after)?.height || 0);
  useEffect(() => {
    if (ready) divider.current?.focus();
  }, [ready]);

  function markChanges() {
    if (count == null) {
      try {
        setCount(highlight(canvas.current, left.current, right.current));
      } catch {
        setCount(-1);
        return;
      }
    }
    setMarked(true);
  }

  function moveDivider(event) {
    const step = event.shiftKey ? 10 : 1;
    const next = { ArrowLeft: position - step, ArrowRight: position + step, Home: 0, End: 100 }[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    setPosition(Math.max(0, Math.min(100, next)));
  }

  function layer(id, ref, image, label) {
    if (!image) return null;
    const size = loaded[id] || image;
    return (
      <div className={"image-layer " + (both ? id : "single")} hidden={marked}>
        <img src={image.src} alt={t(label)} ref={ref} draggable={false}
          style={{ width: (size.width / width) * 100 + "%", height: (size.height / height) * 100 + "%",
            imageRendering: width <= 64 && height <= 64 ? "pixelated" : "auto" }}
          onError={() => setError(true)}
          onLoad={({ currentTarget: img }) => {
            const { naturalWidth: w, naturalHeight: h } = img;
            // EXIF orientation can swap the encoded width and height.
            if ((w !== image.width || h !== image.height) && (w !== image.height || h !== image.width)) {
              setError(true);
              return;
            }
            setLoaded(value => ({ ...value, [id]: { width: w, height: h } }));
          }} />
      </div>
    );
  }

  if (error || (!before && !after)) return <p role="alert">{t(invalid)}</p>;
  if (ready && width * height > 8 * 1024 * 1024) {
    return <p role="alert">{t("图片过大。单张不超过 4 MiB，画布不超过 838 万像素。")}</p>;
  }
  return (
    <>
      <div className="image-sides">
        <Side label={from} image={before} dimensions={loaded.before} />
        {both && <div className="image-modes">
          <button type="button" aria-pressed={!marked} disabled={!ready} onClick={() => setMarked(false)}>{t("滑动对照")}</button>
          <button type="button" aria-pressed={marked} disabled={!ready || count === -1} onClick={markChanges}>{t("高亮变化")}</button>
        </div>}
        <Side label={to} image={after} dimensions={loaded.after} />
      </div>
      <div className="image-viewport" aria-busy={!ready}>
        {!ready && <p role="status">{t("正在读取图片…")}</p>}
        <div className="image-stage" style={{ "--split": position + "%", "--ratio": width / height }}>
          {layer("before", left, before, from)}
          {layer("after", right, after, to)}
          {both && ready && <>
            <canvas hidden={!marked} width={width} height={height} ref={canvas}
              role="img" aria-label={t("变化像素高亮图")} />
            {!marked && <>
              <input ref={divider} type="range" min={0} max={100} value={position} onKeyDown={moveDivider}
                aria-label={t("图片分界位置")} onChange={event => setPosition(Number(event.target.value))} />
              <div className="image-divider" aria-hidden="true"><ArrowsLeftRight size={16} /></div>
            </>}
          </>}
        </div>
      </div>
      {both && <div className="image-caption" role="status">
        {count === -1 ? t("无法高亮变化，请用滑块对照。") : marked
          ? count ? t("已高亮 {count} 个变化像素", { count: count.toLocaleString() }) : t("未检测到像素变化")
          : t("拖动分界线或使用方向键对照图片")}
      </div>}
    </>
  );
}

function ReadImages({ api, request }) {
  const { t } = useI18n();
  const [result, setResult] = useState(null);
  const { path, oldPath, area, sha } = request;
  useEffect(() => {
    let active = true;
    api.getImageComparison({ area, path, oldPath, sha }).then(view => {
      if (active) setResult(view || { ok: false });
    }).catch(() => { if (active) setResult({ ok: false }); });
    return () => { active = false; };
  }, [api, area, path, oldPath, sha]);
  if (!result) return <p role="status">{t("正在读取图片…")}</p>;
  if (!result.ok) return <p role="alert">{t(result.reason || unavailable)}</p>;
  return <Picture before={result.before} after={result.after} area={area} />;
}

export function ImageComparison({ api, request, onClose }) {
  const { t } = useI18n();
  const { area, sha, path, oldPath } = request;
  return (
    <WorkspaceDialog className="image-comparison" title={t("对比图片")} onClose={onClose}
      tools={<code title={path}>{sha && <b>{sha.slice(0, 8)} · </b>}{path}</code>}>
      <ReadImages key={JSON.stringify([area, sha, path, oldPath])} api={api} request={request} />
    </WorkspaceDialog>
  );
}

export default ImageComparison;
