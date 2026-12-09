/**
 * 输入框高度的拖拽算术（Composer 顶边把手）。
 *
 * 单独放纯函数里有三个理由：
 *   - 上下限是**产品值**（DSH 的 `.input` 是 `min-height:36` / `max-height:336`，
 *     见 docs/12 §3.8），组件里散着写容易和 CSS 漂移；
 *   - `getBoundingClientRect()` 在 jsdom 里恒为 0，真机上才有效 —— 纯函数能直接测边界，
 *     不必在测试里伪造几何；
 *   - 拖拽方向只有一个容易写反的符号：**指针往上（deltaY < 0）= 输入框变高**。
 */

/** 与 `styles.css` 的 `.pg-composer-input { min-height }` 同值。 */
export const COMPOSER_INPUT_MIN_H = 36;
/** 与 `styles.css` 的 `.pg-composer-input { max-height }` 同值（DSH 原值 336）。 */
export const COMPOSER_INPUT_MAX_H = 336;

/** 把任意高度收进 [36, 336]；NaN / Infinity 退回最小值（不写 NaN 到 style）。 */
export function clampComposerInputHeight(h: number): number {
  if (!Number.isFinite(h)) return COMPOSER_INPUT_MIN_H;
  return Math.min(COMPOSER_INPUT_MAX_H, Math.max(COMPOSER_INPUT_MIN_H, Math.round(h)));
}

/**
 * 一次拖拽位移后的输入框高度。
 *
 * @param startHeight - 按下时量到的输入框高度（px）
 * @param deltaY - 指针相对按下点的纵向位移（**向下为正**，所以要用 `start - deltaY`）
 */
export function resizeComposerInputHeight(startHeight: number, deltaY: number): number {
  return clampComposerInputHeight(startHeight - deltaY);
}
