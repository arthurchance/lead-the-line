export function joinAssetUrl(base, file) {
    const suffix = base.search(/[?#]/);
    const path = suffix < 0 ? base : base.slice(0, suffix);
    const separator = path === '' || path.endsWith('/') ? '' : '/';
    return path + separator + file + base.slice(path.length);
}
//# sourceMappingURL=asset-url.js.map