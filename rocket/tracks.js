/** GLTFLoader marks its cubic-spline interpolant factory with this flag. */
export function isGltfCubicSpline(track) {
    return track.createInterpolant.isInterpolantFactoryMethodGLTFCubicSpline === true;
}
/** Like three's clone, preserves a loader's interpolant, but shares keyframes unless values are replaced. */
export function copyTrack(track, name, values = track.values) {
    const Track = track.constructor;
    const copy = new Track(name, track.times, values, track.getInterpolation());
    copy.createInterpolant = track.createInterpolant;
    return copy;
}
//# sourceMappingURL=tracks.js.map