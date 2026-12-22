/** One weight on both sides of an ARKit left/right pair: `both(44, 'MouthSmile', 1)` is `AK_44_MouthSmileLeft` and `AK_45_MouthSmileRight`. */
const both = (n, shape, weight) => ({
    [`AK_${n < 10 ? '0' : ''}${n}_${shape}Left`]: weight,
    [`AK_${n < 9 ? '0' : ''}${n + 1}_${shape}Right`]: weight,
});
/**
 * Seven expressions as ARKit face-shape weights (the `AK_` set every level
 * carries). Tuned by side-by-side renders on a woman, a man and a child at
 * `mid` (docs/images/expressions.webp). `neutral` holds no shapes: setting it
 * fades the last expression out. None uses the blink or gaze shapes
 * (`EyeBlink`, `EyeLook…`), so a blinker and a look-at can run on top.
 */
export const EXPRESSIONS = {
    neutral: {},
    happy: {
        ...both(44, 'MouthSmile', 1),
        ...both(28, 'MouthDimple', 0.6),
        ...both(48, 'MouthUpperUp', 0.3),
        ...both(34, 'MouthLowerDown', 0.25),
        AK_25_JawOpen: 0.08,
        ...both(19, 'EyeSquint', 1),
        ...both(7, 'CheekSquint', 1),
        AK_03_BrowInnerUp: 0.15,
        ...both(4, 'BrowOuterUp', 0.35),
    },
    sad: {
        AK_03_BrowInnerUp: 1,
        ...both(1, 'BrowDown', 0.3),
        ...both(30, 'MouthFrown', 0.9),
        AK_42_MouthShrugLower: 0.5,
        ...both(19, 'EyeSquint', 0.5),
    },
    angry: {
        ...both(1, 'BrowDown', 1),
        ...both(21, 'EyeWide', 0.3),
        ...both(50, 'NoseSneer', 0.6),
        ...both(36, 'MouthPress', 1),
        ...both(30, 'MouthFrown', 1),
        AK_42_MouthShrugLower: 0.5,
    },
    surprised: {
        AK_03_BrowInnerUp: 1,
        ...both(4, 'BrowOuterUp', 1),
        ...both(21, 'EyeWide', 1),
        AK_25_JawOpen: 0.5,
        AK_32_MouthFunnel: 0.2,
    },
    afraid: {
        AK_03_BrowInnerUp: 1,
        ...both(1, 'BrowDown', 0.25),
        ...both(4, 'BrowOuterUp', 0.5),
        ...both(21, 'EyeWide', 1),
        ...both(46, 'MouthStretch', 1),
        ...both(34, 'MouthLowerDown', 0.4),
        AK_25_JawOpen: 0.15,
    },
    disgusted: {
        AK_50_NoseSneerLeft: 1,
        AK_51_NoseSneerRight: 0.6,
        AK_48_MouthUpperUpLeft: 0.9,
        AK_49_MouthUpperUpRight: 0.4,
        AK_43_MouthShrugUpper: 0.3,
        ...both(30, 'MouthFrown', 0.5),
        ...both(1, 'BrowDown', 0.4),
        ...both(19, 'EyeSquint', 0.6),
        AK_07_CheekSquintLeft: 0.6,
        AK_08_CheekSquintRight: 0.3,
        AK_33_MouthLeft: 0.2,
    },
};
/**
 * Sets a named expression (or any table of face-shape weights) on one
 * avatar and fades to it. Only the shapes the expression uses are written,
 * so lip-sync visemes, blinks and your own `setMorph` calls on other shapes
 * keep their values. On a shape both write (`AK_25_JawOpen`), the later
 * write wins: while a fade runs, `update` writes the expression's shapes
 * each call; once it ends, it leaves them alone until the next `set`.
 */
export class FaceExpression {
    avatar;
    /** The shapes it holds, each with [start, target] of the last fade; null after `dispose`. */
    #shapes = new Map();
    #time = 0;
    #duration = 0;
    #ease = 0;
    /** Writes one shape at `#ease`: made once, so a fade step allocates nothing. */
    #write = (fade, name) => {
        this.avatar.setMorph(name, fade[0] + (fade[1] - fade[0]) * this.#ease);
        if (this.#ease === 1 && !fade[1])
            this.#shapes.delete(name);
    };
    constructor(avatar) {
        this.avatar = avatar;
    }
    /** True while a fade is running. */
    get fading() {
        return this.#time < this.#duration;
    }
    /**
     * Fades to an expression: a name from `EXPRESSIONS` or a table of shape
     * weights by the file's own names (names the file lacks are skipped). Each
     * shape fades from the value it has now, so a second `set` during a fade
     * turns it round without a jump. Shapes of the last expression that the
     * new one does not use fade to 0 and are then left alone. Throws a
     * `RangeError` for an unknown name.
     */
    set(expression, options = {}) {
        const table = typeof expression === 'string'
            ? Object.hasOwn(EXPRESSIONS, expression)
                ? EXPRESSIONS[expression]
                : null
            : expression;
        if (!table)
            throw new RangeError(`rocketbox-threejs: unknown expression "${String(expression)}"`);
        const { avatar } = this;
        const { weight = 1, fade = 0.3 } = options;
        const shapes = new Map();
        if (!this.#shapes)
            return;
        for (const name of this.#shapes.keys())
            shapes.set(name, [avatar.getMorph(name) ?? 0, 0]);
        for (const name in table) {
            // 0 to 1, NaN as 0
            if (avatar.morphs.has(name))
                shapes.set(name, [avatar.getMorph(name) ?? 0, Math.max(0, Math.min(1, table[name] * weight)) || 0]);
        }
        this.#shapes = shapes;
        this.#time = 0;
        this.#duration = fade > 0 && fade < Infinity ? fade : 0;
        this.#step();
    }
    /** Moves the fade on by `delta` seconds. Call it each frame; it does nothing between fades. */
    update(delta) {
        if (this.fading && delta > 0) {
            this.#time += delta;
            this.#step();
        }
    }
    /** Sets the shapes this expression holds back to 0 at once and stops. `set` and `update` do nothing after it. */
    dispose() {
        this.#shapes?.forEach((_, name) => this.avatar.setMorph(name, 0));
        this.#shapes = null;
        this.#duration = 0;
    }
    #step() {
        const t = this.fading ? this.#time / this.#duration : 1;
        this.#ease = t * t * (3 - 2 * t);
        this.#shapes.forEach(this.#write);
    }
}
//# sourceMappingURL=expressions.js.map