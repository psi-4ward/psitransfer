function sanitizeSegment(str) {
  return String(str || '').replace(/[\0/\\]+/g, '_').trim();
}

function splitExt(name) {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return [name, ''];
  return [name.slice(0, dot), name.slice(dot)];
}

export function disambiguateFileNames(existingNames, incomingFiles) {
  const used = new Set(existingNames || []);
  const counts = new Map();
  for (const name of used) {
    counts.set(name, (counts.get(name) || 0) + 1);
  }

  const parsed = Array.from(incomingFiles || []).map(file => {
    const baseName = sanitizeSegment(file && file.name) || 'file';
    const rawRel = String((file && (file.fullPath || file.webkitRelativePath)) || '').replace(/^\/+/, '');
    const parts = rawRel.split(/[/\\]+/).filter(Boolean);
    const dirPrefix = parts.length > 1
      ? parts.slice(0, -1).map(sanitizeSegment).filter(Boolean).join(' - ')
      : '';
    counts.set(baseName, (counts.get(baseName) || 0) + 1);
    return { baseName, dirPrefix };
  });

  return parsed.map(({ baseName, dirPrefix }) => {
    let candidate = (counts.get(baseName) > 1 && dirPrefix)
      ? `${dirPrefix} - ${baseName}`
      : baseName;

    if (used.has(candidate)) {
      const [stem, ext] = splitExt(candidate);
      let n = 2;
      while (used.has(`${stem} (${n})${ext}`)) n++;
      candidate = `${stem} (${n})${ext}`;
    }

    used.add(candidate);
    return candidate;
  });
}
