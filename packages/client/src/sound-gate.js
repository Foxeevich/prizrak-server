// sound-gate.js — «лесенка» звука входящих (2.1.152 / Android 2.1.190, Fox 28.09):
//   «Если несколько сообщений прилетает — отсрочка звука секунд 15–20. Первое воспроизводит звук, остальные в течение
//    15–20 секунд нет, потом снова звук и таймаут уже побольше — динамически».
//
// Правило:
//   • первое сообщение — звук, дальше пауза STEPS[0] (15 с): входящие в паузе приходят без звука (баннер/бейдж как обычно);
//   • первое сообщение ПОСЛЕ паузы — снова звук, но следующая пауза длиннее: 15 с → 30 с → 60 с → 2 мин (потолок);
//   • тишина (ни одного входящего) дольше RESET_MS (2 мин) — лесенка сбрасывается на первую ступень;
//   • force (меня упомянули через @) — звук даже в паузе, но лесенка сдвигается так же, как от обычного звука.
// Лесенка одна на все чаты (иначе три оживлённые группы всё равно звенят непрерывно). Чистые функции, время подменяемо.

export const SOUND_STEPS = [15000, 30000, 60000, 120000];
export const SOUND_RESET_MS = 120000;

export function createSoundGate({ steps = SOUND_STEPS, resetMs = SOUND_RESET_MS, now = () => Date.now() } = {}) {
  let step = 0, quietUntil = 0, lastMsgAt = 0;
  return {
    /** Пришло входящее, которое ДОЛЖНО звенеть по остальным правилам (не мьют, не открытый чат…). → звенеть ли сейчас. */
    shouldRing({ force = false } = {}) {
      const t = now();
      if (lastMsgAt && t - lastMsgAt > resetMs) { step = 0; quietUntil = 0; } // долго было тихо — всё заново
      lastMsgAt = t;
      if (t < quietUntil && !force) return false;
      quietUntil = t + steps[Math.min(step, steps.length - 1)];
      if (step < steps.length - 1) step++;
      return true;
    },
    /** Для журнала/тестов. */
    state() { return { step, quietUntil, lastMsgAt }; },
    reset() { step = 0; quietUntil = 0; lastMsgAt = 0; },
  };
}
