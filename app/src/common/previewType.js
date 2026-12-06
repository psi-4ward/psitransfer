const TEXT_MIME_RE = /^(text\/|application\/(xml|xhtml\+xml|json|javascript|x-javascript|x-sh|x-httpd-php|x-yaml)|.*(\+xml|\+json))$/i;
const TEXT_EXT_RE = /\.(jsx|vue|sh|pug|less|scss|sass|c|h|conf|log|bat|cmd|lua|class|java|py|php|yml|yaml|sql|md)$/i;

export function getPreviewType(file, maxSize) {
  if (!file || !file.metadata) return false;
  if (file.metadata.retention === 'one-time') return false;
  if (file.size > maxSize) return false;
  const mime = typeof file.metadata.type === 'string'
    ? file.metadata.type.split(';')[0].trim()
    : '';
  if (mime && /^image\//i.test(mime)) return 'image';
  if ((mime && TEXT_MIME_RE.test(mime)) || (file.metadata.name && TEXT_EXT_RE.test(file.metadata.name))) {
    return 'text';
  }
  return false;
}

export function extractSidFromPathname(pathname) {
  return String(pathname || '').replace(/\/+$/, '').split('/').pop() || '';
}
