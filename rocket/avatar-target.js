function isObject3D(target) {
    return target.isObject3D === true;
}
export function avatarScene(target) {
    return isObject3D(target) ? target : target.scene;
}
//# sourceMappingURL=avatar-target.js.map