/**
 * The transcript's one scroll owner. It follows new output while the reader
 * is at the bottom and leaves them where they are once they scroll up; layout
 * that changes on its own (images decoding, the activity folding, the
 * composer growing) is caught by watching sizes, not by every writer
 * remembering to scroll.
 *
 * While a final answer is streaming, following stops with the answer's top at
 * the top of the log instead of chasing the bottom. The reader can then see
 * the message from its start while the rest arrives below. Once they have
 * scrolled up, neither that rule nor the end of the turn moves the view.
 */
import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue';

// Within this many pixels of the end still counts as "at the bottom".
const SLACK = 4;
// The answer starts this far below the top of the log, so it does not touch
// the chat header.
const TOP_PAD = 16;

export function useStickToBottom(scroller: Ref<HTMLElement | undefined>, content: Ref<HTMLElement | undefined>) {
  const pinned = ref(true);
  let observer: ResizeObserver | undefined;
  // The answer whose top stopped the scroll. Once the reader asks to go to the
  // latest, this same answer is no longer capped again; a new answer is.
  let capTarget: HTMLElement | null = null;
  // Set when the reader leaves the bottom (and cleared when they return), so a
  // capped answer that is replaced by another message can resume following.
  let readerLeft = false;
  // The scrollTop our own last scroll aimed at. Its scroll event is not the
  // reader's; without this, the programmatic move to a capped answer would
  // look like the reader moving away.
  let expected: number | null = null;
  let touchY: number | null = null;

  const atBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight <= SLACK;
  const canScroll = (el: HTMLElement | undefined) => Boolean(el && el.scrollHeight > el.clientHeight + 1);

  /** The newest answer whose turn is still working. */
  const liveAnswer = (): HTMLElement | null => {
    const answers = content.value?.querySelectorAll<HTMLElement>('.turn.live [data-part="answer"]');
    return answers?.length ? answers[answers.length - 1]! : null;
  };

  function scrollTo(el: HTMLElement, top: number) {
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    const goal = Math.max(0, Math.min(max, top));
    if (Math.abs(el.scrollTop - goal) < 0.5) return;
    expected = goal;
    el.scrollTop = goal;
  }

  function toBottom() {
    const el = scroller.value;
    if (el) scrollTo(el, el.scrollHeight);
  }

  /** Drop a cap whose answer finished or was replaced; a replaced draft can resume following. */
  function settleAnswer() {
    if (!capTarget) return;
    if (!capTarget.isConnected || !capTarget.closest('.turn.live')) {
      const removed = !capTarget.isConnected;
      capTarget = null;
      // A capped draft that turned out to be narration, not the answer, must
      // not leave the reader stranded above the tools and the real answer.
      if (removed && !readerLeft) pinned.value = true;
    }
  }

  function follow() {
    const el = scroller.value;
    if (!el) return;
    settleAnswer();
    if (!pinned.value) return;
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    if (max <= 0) return;

    const answer = liveAnswer();
    if (answer && answer !== capTarget) {
      const top = answer.getBoundingClientRect().top - el.getBoundingClientRect().top;
      const anchored = el.scrollTop + top - TOP_PAD;
      if (anchored < max - 0.5) {
        scrollTo(el, Math.max(0, anchored));
        capTarget = answer;
        pinned.value = false;
        return;
      }
    }
    scrollTo(el, max);
  }

  function onScroll() {
    const el = scroller.value;
    if (!el) return;
    if (expected !== null && Math.abs(el.scrollTop - expected) <= 1) {
      expected = null;
      return;
    }
    expected = null;
    if (atBottom(el)) {
      pinned.value = true;
      readerLeft = false;
    } else {
      pinned.value = false;
      readerLeft = true;
    }
  }

  // A wheel, touch or keyboard gesture is the reader leaving before the
  // scroll event can race a content resize. Without these, a resize callback
  // can put the view back at the bottom between the gesture and its event.
  // A click is not a scroll: clicking the empty margin must not detach follow.
  function onWheel(e: WheelEvent) {
    if (e.deltaY < 0 && canScroll(scroller.value)) {
      pinned.value = false;
      readerLeft = true;
    }
  }
  function onTouchStart(e: TouchEvent) {
    touchY = e.touches[0]?.clientY ?? null;
  }
  function onTouchMove(e: TouchEvent) {
    const y = e.touches[0]?.clientY ?? null;
    // Dragging the content down moves the view upward.
    if (touchY !== null && y !== null && y > touchY + 1 && canScroll(scroller.value)) {
      pinned.value = false;
      readerLeft = true;
    }
    touchY = y ?? touchY;
  }
  function onTouchEnd() {
    touchY = null;
  }
  function onKey(e: KeyboardEvent) {
    const target = e.target as HTMLElement | null;
    if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (target !== document.body && target !== document.documentElement && target && !scroller.value?.contains(target)) return;
    if ((e.key === 'PageUp' || e.key === 'ArrowUp' || e.key === 'Home' || (e.key === ' ' && e.shiftKey)) && canScroll(scroller.value)) {
      pinned.value = false;
      readerLeft = true;
    }
  }

  /** Back to the newest output, following again (a chat switch, sending, Jump to latest). */
  function pin() {
    pinned.value = true;
    readerLeft = false;
    requestAnimationFrame(() => { if (pinned.value) toBottom(); });
  }

  /**
   * Stop at the top of a message instead of at the bottom, the same state the
   * final answer reaches while streaming. A short message that cannot reach the
   * top stays pinned to the bottom, so it still counts as read.
   */
  function anchorTo(target: HTMLElement) {
    const el = scroller.value;
    if (!el) return;
    capTarget = null;
    const top = target.getBoundingClientRect().top - el.getBoundingClientRect().top;
    const anchored = el.scrollTop + top - TOP_PAD;
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    if (max > 0 && anchored < max - 0.5) {
      pinned.value = false;
      readerLeft = true;
      scrollTo(el, Math.max(0, anchored));
    } else {
      pin();
    }
  }

  onMounted(() => {
    observer = new ResizeObserver(follow);
    if (scroller.value) observer.observe(scroller.value);
    if (content.value) observer.observe(content.value);
    const el = scroller.value;
    el?.addEventListener('scroll', onScroll, { passive: true });
    el?.addEventListener('wheel', onWheel, { passive: true });
    el?.addEventListener('touchstart', onTouchStart, { passive: true });
    el?.addEventListener('touchmove', onTouchMove, { passive: true });
    el?.addEventListener('touchend', onTouchEnd, { passive: true });
    el?.addEventListener('touchcancel', onTouchEnd, { passive: true });
    window.addEventListener('keydown', onKey);
  });
  onBeforeUnmount(() => {
    observer?.disconnect();
    const el = scroller.value;
    el?.removeEventListener('scroll', onScroll);
    el?.removeEventListener('wheel', onWheel);
    el?.removeEventListener('touchstart', onTouchStart);
    el?.removeEventListener('touchmove', onTouchMove);
    el?.removeEventListener('touchend', onTouchEnd);
    el?.removeEventListener('touchcancel', onTouchEnd);
    window.removeEventListener('keydown', onKey);
  });

  return { pinned, pin, anchorTo, toBottom, atEnd: () => Boolean(scroller.value && atBottom(scroller.value)) };
}
