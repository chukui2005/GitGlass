import { pathSegments } from "./file-labels.js";

// Names are suggestions, never write permissions. Keep matching local to a
// package so a test in one application cannot pull in another app's files.
function feature(path) {
  const parts = pathSegments(path);
  const file = parts.pop();
  const boundary = /^(packages|apps|services)$/.test(parts[0]) && parts.length > 1
    ? parts.splice(0, 2).join("/") : "";
  const stem = file.replace(/\.[^.]+$/, "").replace(/(\.(spec|test|ui|integration|unit))+$/i, "") || file;
  const folders = parts.filter(part => !/^(src|lib|tests?|__tests__|unit|integration|ui|specs?|electron|components)$/i.test(part));
  const area = folders[0] || "";
  const name = /^(index|main|mod)$/i.test(stem) && area ? area : stem;
  const topic = name.replace(/^use[-_]/, "").split(/[-_. ]/)[0] || name;
  return { boundary, area, topic: topic.toLowerCase() };
}

export function checkpointGroups(files) {
  const groups = new Map();
  const rows = files.map(file => ({ file, ...feature(file.path) }));
  const counts = new Map();
  for (const { boundary, topic } of rows) {
    const key = boundary + "/" + topic;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  for (const { file, boundary, area, topic } of rows) {
    const label = counts.get(boundary + "/" + topic) > 1 ? topic : area || topic;
    const group = boundary ? boundary + "/" + label : label;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(file);
  }
  return [...groups].map(([name, members]) => ({ name, files: members }));
}

export function togglePaths(selected, paths) {
  const next = new Set(selected);
  const remove = paths.every(path => selected.has(path));
  for (const path of paths) {
    if (remove) next.delete(path);
    else next.add(path);
  }
  return next;
}
