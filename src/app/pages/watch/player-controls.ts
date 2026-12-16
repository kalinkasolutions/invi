import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { Icon } from '../../shared/icon';
import { formatDuration } from '../../shared/format';
import { jumpSeconds, tapZone, TapZone } from './jumps';
import { watchLink, youtubeLink } from './share-link';
import { frameAt, StoryboardFrame } from './storyboard';
import { speeds, VideoState } from './video-state';

export interface CaptionChoice {
  label: string;
}

type Menu = 'settings' | 'captions' | null;

type Direction = 1 | -1;

interface Press {
  x: number;
  y: number;
  controlsWereShown: boolean;
  holdTimer: ReturnType<typeof setTimeout>;
  // Moved too far to be a tap: a swipe, or the phone's notification shade being pulled down.
  moved: boolean;
  // Speed to go back to once the finger lifts; set while holding plays faster.
  speedBeforeHold?: number;
}

interface JumpShown {
  id: number;
  direction: Direction;
  text: string;
}

const hideAfterMs = 2500;
// A tap on hidden controls only brings them back, so they stay a while to be used.
const tapRevealMs = 5000;
// Measured on a phone: double taps took 175 ms typically, 203 ms at the slowest.
const doubleTapMs = 220;
// Taps this close after a jump, on the same side, jump again and further.
const jumpSeriesMs = 800;
const noticeMs = 1500;
// Roughly the context menu's size, so it opens inside the player even near its edges.
const contextMenuWidth = 260;
const contextMenuHeight = 200;
const holdMs = 500;
const holdSpeed = 2;
// A finger moving further than this is scrolling or swiping, not tapping or holding.
const tapSlopPx = 10;

/** The player's own controls: a timeline with preview thumbnails, and the buttons below it. */
@Component({
  selector: 'app-player-controls',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon],
  host: {
    '[class.visible]': 'visible()',
    '(pointermove)': 'onPointerMove($event)',
    '(document:keydown.escape)': 'closeMenus()',
    '(document:pointerdown)': 'onPagePointerDown($event)',
  },
  templateUrl: './player-controls.html',
  styleUrl: './player-controls.css',
})
export class PlayerControls {
  readonly state = input.required<VideoState>();
  readonly videoId = input.required<string>();
  readonly frames = input<StoryboardFrame[]>([]);
  readonly qualities = input<number[]>([]);
  readonly quality = input(0);
  readonly captions = input<CaptionChoice[]>([]);
  readonly caption = input(-1);
  readonly fullscreen = input(false);
  readonly qualityChange = output<number>();
  readonly captionChange = output<number>();
  readonly fullscreenToggle = output<void>();

  protected readonly speeds = speeds;
  protected readonly pictureInPicture = 'pictureInPictureEnabled' in document && document.pictureInPictureEnabled;
  protected readonly menu = signal<Menu>(null);
  protected readonly contextMenuAt = signal<{ left: number; top: number } | null>(null);
  protected readonly notice = signal<string | null>(null);
  protected readonly holdingFaster = signal(false);
  protected readonly holdSpeed = holdSpeed;
  protected readonly clockTime = clockTime;
  private readonly shownByUser = signal(true);
  private readonly scrubTime = signal<number | null>(null);
  private readonly hoverTime = signal<number | null>(null);
  private readonly hoverX = signal(0);
  protected readonly pointerOnBar = signal(false);

  private readonly timeline = viewChild.required<ElementRef<HTMLElement>>('timeline');
  private readonly host: HTMLElement = inject(ElementRef).nativeElement;
  private hideTimer?: ReturnType<typeof setTimeout>;
  private tapTimer?: ReturnType<typeof setTimeout>;
  // A click played or paused right away; a second click within doubleTapMs undoes that.
  private firstTapToggledPlay = false;
  private jumpSeries: { direction: Direction; count: number; at: number } | null = null;
  private jumpShownTimer?: ReturnType<typeof setTimeout>;
  private noticeTimer?: ReturnType<typeof setTimeout>;
  private press?: Press;
  private jumpId = 0;
  private readonly jumpShown = signal<JumpShown | null>(null);
  // A list of one, so each jump gets a fresh element and its fade starts over.
  protected readonly jumpsShown = computed(() => {
    const shown = this.jumpShown();
    return shown ? [shown] : [];
  });

  // Paused, scrubbing, pointed at or with a menu open, the controls stay; while playing they fade after a while.
  protected readonly visible = computed(
    () =>
      this.shownByUser() ||
      !this.state().playing() ||
      this.menu() !== null ||
      this.contextMenuAt() !== null ||
      this.scrubTime() !== null ||
      this.pointerOnBar(),
  );
  protected readonly shownTime = computed(() => this.scrubTime() ?? this.state().currentTime());
  protected readonly playedPercent = computed(() => percentOf(this.shownTime(), this.state().duration()));
  protected readonly bufferedPercent = computed(() => percentOf(this.state().bufferedEnd(), this.state().duration()));
  protected readonly timeText = computed(
    () => `${clockTime(this.shownTime())} / ${clockTime(this.state().duration())}`,
  );

  /** Where the preview sits above the timeline, and which thumbnail it shows. */
  protected readonly preview = computed(() => {
    const time = this.scrubTime() ?? this.hoverTime();
    if (time === null) {
      return null;
    }
    const frame = frameAt(this.frames(), time);
    const width = frame?.width ?? 60;
    const barWidth = this.host.clientWidth;
    const left = Math.min(Math.max(this.hoverX() - width / 2, 8), barWidth - width - 8);
    return { left, frame, time: clockTime(time) };
  });

  constructor() {
    // Starting to play starts the countdown; otherwise the controls would stay until the first touch.
    effect(() => {
      if (this.state().playing()) {
        untracked(() => this.reveal());
      }
    });
    inject(DestroyRef).onDestroy(() => {
      clearTimeout(this.hideTimer);
      clearTimeout(this.tapTimer);
      clearTimeout(this.jumpShownTimer);
      clearTimeout(this.noticeTimer);
      this.endPress();
    });
  }

  /** Shows the controls and starts the countdown to hide them again. */
  reveal(forMs = hideAfterMs): void {
    this.shownByUser.set(true);
    clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => this.shownByUser.set(false), forMs);
  }

  protected onPointerMove(event: PointerEvent): void {
    if (event.pointerType === 'mouse') {
      this.reveal();
    }
  }

  /**
   * A tap or click plays or pauses; on a touch screen with the controls hidden, it only shows them.
   * A double tap jumps (left and right third) or goes full screen (middle third); taps right after a
   * jump keep jumping. A mouse click acts at once and a double click undoes it; a touch tap waits to
   * see whether a second one follows, so a double tap never pauses the video on the way. Swipes and
   * holds are not taps.
   */
  protected onSurfaceTap(event: PointerEvent): void {
    const press = this.press;
    this.endPress();
    if (event.button !== 0 || !press || press.moved || press.speedBeforeHold !== undefined) {
      return;
    }
    if (this.menu() || this.contextMenuAt()) {
      this.closeMenus();
      return;
    }
    const zone = tapZone(event.offsetX, this.host.clientWidth);
    if (this.continuesJumps(zone)) {
      this.jump(zone);
      return;
    }
    if (this.tapTimer) {
      clearTimeout(this.tapTimer);
      this.tapTimer = undefined;
      if (this.firstTapToggledPlay) {
        this.state().togglePlay();
      }
      this.onDoubleTap(zone);
      return;
    }
    const onlyReveal = event.pointerType === 'touch' && !press.controlsWereShown;
    const actNow = event.pointerType === 'mouse';
    const act = () => {
      if (onlyReveal) {
        this.reveal(tapRevealMs);
      } else {
        this.state().togglePlay();
        this.reveal();
      }
    };
    this.firstTapToggledPlay = actNow;
    if (actNow) {
      act();
    }
    this.tapTimer = setTimeout(() => {
      this.tapTimer = undefined;
      if (!actNow) {
        act();
      }
    }, doubleTapMs);
  }

  protected startScrub(event: PointerEvent): void {
    this.timeline().nativeElement.setPointerCapture(event.pointerId);
    this.scrubTime.set(this.timeAt(event));
    this.menu.set(null);
  }

  protected moveOverTimeline(event: PointerEvent): void {
    const time = this.timeAt(event);
    if (this.scrubTime() !== null) {
      this.scrubTime.set(time);
    } else if (event.pointerType === 'mouse') {
      this.hoverTime.set(time);
    }
  }

  protected endScrub(event: PointerEvent): void {
    const time = this.scrubTime();
    if (time !== null) {
      this.state().seekTo(time);
    }
    this.scrubTime.set(null);
    if (event.pointerType !== 'mouse') {
      this.hoverTime.set(null);
    }
    this.reveal();
  }

  protected cancelScrub(): void {
    this.scrubTime.set(null);
    this.hoverTime.set(null);
  }

  protected leaveTimeline(): void {
    if (this.scrubTime() === null) {
      this.hoverTime.set(null);
    }
  }

  protected toggleMenu(menu: Menu): void {
    this.contextMenuAt.set(null);
    this.menu.set(this.menu() === menu ? null : menu);
  }

  protected closeMenus(): void {
    this.menu.set(null);
    this.contextMenuAt.set(null);
  }

  protected onPagePointerDown(event: PointerEvent): void {
    if (!this.host.contains(event.target as Node)) {
      this.contextMenuAt.set(null);
    }
  }

  protected onSurfacePress(event: PointerEvent): void {
    this.endPress();
    if (event.button !== 0) {
      return;
    }
    this.press = {
      x: event.clientX,
      y: event.clientY,
      controlsWereShown: this.visible(),
      moved: false,
      holdTimer: setTimeout(() => this.startHoldingFaster(), holdMs),
    };
  }

  protected onSurfacePressMove(event: PointerEvent): void {
    const press = this.press;
    if (press && !press.moved && Math.hypot(event.clientX - press.x, event.clientY - press.y) > tapSlopPx) {
      press.moved = true;
      clearTimeout(press.holdTimer);
    }
  }

  /** Lifting the finger, or the browser taking the touch over, ends a faster hold too. */
  protected endPress(): void {
    const press = this.press;
    this.press = undefined;
    if (!press) {
      return;
    }
    clearTimeout(press.holdTimer);
    if (press.speedBeforeHold !== undefined) {
      this.state().setSpeedForNow(press.speedBeforeHold);
      this.holdingFaster.set(false);
    }
  }

  private startHoldingFaster(): void {
    const press = this.press;
    if (!press || press.moved || !this.state().playing()) {
      return;
    }
    press.speedBeforeHold = this.state().element.playbackRate;
    this.state().setSpeedForNow(holdSpeed);
    this.holdingFaster.set(true);
  }

  /** A phone sends this on a long press too, but there holding plays faster instead. */
  protected onContextMenu(event: MouseEvent): void {
    event.preventDefault();
    if (!this.press) {
      this.openContextMenu(event.clientX, event.clientY);
    }
  }

  /** Our own menu in place of the browser's, at the pointer but kept inside the player. */
  private openContextMenu(clientX: number, clientY: number): void {
    const box = this.host.getBoundingClientRect();
    this.menu.set(null);
    this.contextMenuAt.set({
      left: Math.max(Math.min(clientX - box.left, box.width - contextMenuWidth), 0),
      top: Math.max(Math.min(clientY - box.top, box.height - contextMenuHeight), 0),
    });
  }

  protected toggleLoop(): void {
    this.state().setLoop(!this.state().loop());
    this.closeMenus();
  }

  protected copyLink(atCurrentTime: boolean, onYouTube = false): void {
    const seconds = atCurrentTime ? this.state().element.currentTime : 0;
    const link = onYouTube ? youtubeLink(this.videoId(), seconds) : watchLink(location.origin, this.videoId(), seconds);
    navigator.clipboard
      .writeText(link)
      .then(
        () => this.showNotice('Link copied'),
        () => this.showNotice('Couldn’t copy the link'),
      );
    this.closeMenus();
  }

  protected chooseSpeed(speed: number): void {
    this.state().setSpeed(speed);
    this.menu.set(null);
  }

  protected chooseQuality(quality: number): void {
    this.qualityChange.emit(quality);
    this.menu.set(null);
  }

  protected chooseCaption(index: number): void {
    this.captionChange.emit(index);
    this.menu.set(null);
  }

  protected togglePictureInPicture(): void {
    const element = this.state().element;
    const request = document.pictureInPictureElement
      ? document.exitPictureInPicture()
      : element.requestPictureInPicture();
    request.catch(() => undefined);
  }

  protected setVolume(event: Event): void {
    this.state().setVolume(Number((event.target as HTMLInputElement).value));
  }

  private onDoubleTap(zone: TapZone): void {
    if (zone === 'middle') {
      this.fullscreenToggle.emit();
    } else {
      this.jump(zone);
    }
  }

  private continuesJumps(zone: TapZone): zone is Exclude<TapZone, 'middle'> {
    const series = this.jumpSeries;
    return (
      series !== null &&
      zone !== 'middle' &&
      directionOf(zone) === series.direction &&
      Date.now() - series.at < jumpSeriesMs
    );
  }

  /** 5, 10, 15, 20, then 30 seconds for each jump in a row; the amount shows on that side. */
  private jump(zone: Exclude<TapZone, 'middle'>): void {
    const direction = directionOf(zone);
    const count = this.continuesJumps(zone) ? this.jumpSeries!.count + 1 : 1;
    this.jumpSeries = { direction, count, at: Date.now() };
    const seconds = jumpSeconds(count);
    this.state().seekBy(direction * seconds);
    this.jumpShown.set({ id: ++this.jumpId, direction, text: `${direction > 0 ? '+' : '−'}${seconds}` });
    clearTimeout(this.jumpShownTimer);
    this.jumpShownTimer = setTimeout(() => this.jumpShown.set(null), jumpSeriesMs);
  }

  private showNotice(text: string): void {
    this.notice.set(text);
    clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => this.notice.set(null), noticeMs);
  }

  private timeAt(event: PointerEvent): number {
    const timeline = this.timeline().nativeElement.getBoundingClientRect();
    const fraction = Math.min(Math.max((event.clientX - timeline.left) / timeline.width, 0), 1);
    this.hoverX.set(event.clientX - this.host.getBoundingClientRect().left);
    return fraction * this.state().duration();
  }
}

function directionOf(zone: TapZone): Direction {
  return zone === 'back' ? -1 : 1;
}

function percentOf(part: number, whole: number): number {
  return whole > 0 ? Math.min((part / whole) * 100, 100) : 0;
}

function clockTime(seconds: number): string {
  return formatDuration(Math.floor(seconds)) || '0:00';
}
