import type { Replay } from "./replay";

export type TypingSpeed = "auto" | number;
/** Edits waiting behind the current one and the typing steps they need. */
export type Waiting = { readonly files: number; readonly steps: number };

/** Auto types `remaining / catchUpSeconds` characters per second, but never less
 * than a natural rate. An edit therefore takes about
 * `catchUpSeconds * (1 + ln(steps / (catchUpSeconds * naturalRate)))` seconds:
 * 1 for a line, 3 for a file, under 4 for thousands of characters. Agents
 * usually need longer than that to write the next edit, so none is left behind. */
const catchUpSeconds = 1.4;
/** Up to about 20 characters a frame still read as fluid typing. Beyond that,
 * complete lines are easier to follow. */
const lineRate = 500;
/** A pause at the end of a line only looks natural at a typing pace. */
const pauseRate = 80;

/** Once the agent has answered, time left to show the edits still on their way:
 * enough to see each one being written, short enough to end with the answer. */
export const closingTime = (files: number) => Math.min(2000, 400 + 400 * files);
/** Part of the closing time kept for each file still waiting. */
const closingShare = 350;

/** One clock per edit. Only time spent playing counts, including selection holds. */
export class PlaybackClock {
    private readonly naturalRate: number;
    private readonly fastestRate: number;
    private played = 0;
    private credit = 0;
    private rate = 0;
    private speed?: TypingSpeed;
    private linePause = 0;
    hold?: { left: number; total: number };

    constructor(private readonly replay: Replay) {
        const steps = replay.remaining;
        // Give even a one-character correction about 600 ms on a quiet queue,
        // and keep every file of a long queue on screen for at least 400 ms.
        this.naturalRate = Math.min(steps / 0.6, 20 + 3 * Math.sqrt(steps));
        this.fastestRate = steps / 0.4;
    }

    /** A new edit changes the target speed, never the time already spent typing.
     * `closing` is what remains of the closing time once the turn has ended. */
    tick(elapsed: number, speed: TypingSpeed, maxSeconds: number | null, waiting: Waiting, closing = Infinity) {
        const auto = speed === "auto";
        const limit = (maxSeconds ?? (auto ? 16 : 6)) * 1000;
        const budget = auto ? limit : Math.max(500, limit / (1 + waiting.files));
        this.played += elapsed;
        const left = Math.min(budget - this.played, closing);
        const ending = closing < Infinity;
        if (left <= 0) return "expired";

        const replay = this.replay;
        // Avoid a burst of characters after a stalled editor frame.
        const ms = Math.min(elapsed, 150);
        const remaining = replay.remaining;
        const total = remaining + waiting.steps;
        // Share the closing time by the text to type, without starving later files.
        const closingRate = ending ? Math.max(total * 1000 / closing,
            remaining * 1000 / Math.max(1, closing - closingShare * waiting.files)) : 0;
        const target = auto
            ? Math.min(this.fastestRate, Math.max(this.naturalRate, total / catchUpSeconds, closingRate))
            : speed;
        if (this.speed !== speed) {
            // A manual speed must not inherit buffered lines or a high catch-up rate.
            this.speed = speed;
            this.rate = target;
            this.credit = this.linePause = 0;
        } else {
            // Edits that arrive during a replay, or its closing, speed it up gradually.
            this.rate += (target - this.rate) * (1 - Math.exp(-ms / (ending ? 150 : 400)));
        }
        if (this.hold) {
            this.hold.left = Math.min(this.hold.left, ending ? 200 : Infinity) - ms;
            if (this.hold.left > 0) return "cursor";
            this.hold = undefined;
            replay.step(1);
            return "text";
        }
        if (this.linePause > 0 && !ending) {
            this.linePause -= ms;
            return;
        }

        const rate = Math.max(this.rate, (remaining - this.credit) * 1000 / left);
        this.credit += ms * rate / 1000;
        const count = Math.floor(this.credit);
        if (!count) return;
        // Flush unbroken text after roughly a quarter second.
        if (auto && rate > lineRate && count < remaining && left > 250) {
            const used = replay.stepLines(count);
            if (used) {
                this.credit -= used;
                return "text";
            }
            if (count < rate / 4) return;
        }
        this.credit -= count;
        const previous = replay.text;
        // Only linger at a newline when the remaining text still fits at this rate.
        const canPause = auto && !ending && !waiting.files && rate <= pauseRate && left - remaining * 1000 / rate > 160;
        if (replay.step(count, canPause) === "newline") this.linePause = 120;
        if (replay.selection) {
            const total = Math.min(1000, Math.max(300, 15000 / this.rate), left / 4);
            this.hold = { left: total, total };
            this.credit = 0;
        }
        return previous === replay.text ? "cursor" : "text";
    }
}
