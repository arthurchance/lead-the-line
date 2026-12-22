/** The holders `attachToHand` puts on hand bones. */
const holders = new WeakSet();
/** Marks a node as a hand holder, so `Avatar.clone()` leaves it out. */
export function markHandHolder(holder) {
    holders.add(holder);
}
/** True for a holder `attachToHand` made: a clone of the avatar must not copy it. */
export function isHandHolder(object) {
    return holders.has(object);
}
//# sourceMappingURL=hand-holders.js.map