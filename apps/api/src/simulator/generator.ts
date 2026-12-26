import {
  type ExtraType,
  type InningsNumber,
  type MatchConfig,
  type ScoreboardSnapshot,
  type WicketKind,
} from "@krikbuzz/shared";
import type { DeliveryDraft } from "../db/ball-writer.js";

/**
 * Simple deterministic PRNG (Mulberry32) so tests and demo sequences are reproducible
 * yet feel like an exciting T20 match.
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SHOT_NOTES_BY_RUNS: Record<number, string[]> = {
  0: ["defended_solidly", "beaten_outside_off", "driven_to_mid_off", "yorker_dug_out", "play_and_miss"],
  1: ["worked_to_mid_wicket", "tapped_to_cover", "guided_to_third_man", "pushed_to_long_on"],
  2: ["tucked_behind_square", "placed_into_deep_cover", "flicked_through_mid_wicket"],
  3: ["timed_into_deep_extra", "swept_fine_to_deep"],
  4: ["crisp_cover_drive", "crunched_pull_shot", "clever_late_cut", "lofted_over_mid_off"],
  6: ["huge_slog_sweep", "launched_down_the_ground", "picked_up_over_fine_leg", "towering_pull_shot"],
};

const WICKET_KINDS: WicketKind[] = ["caught", "bowled", "lbw", "caught", "run_out", "stumped"];

function pickBowlerId(
  bowlingTeamPlayers: { id: string; role: string }[],
  overNumber: number,
  prevBowlerId: string | null,
): string {
  const candidates = bowlingTeamPlayers.slice(-5); // last 5 players are primary bowling unit
  const idx = (overNumber - 1) % candidates.length;
  const chosen = candidates[idx]!;
  if (chosen.id !== prevBowlerId) return chosen.id;
  return candidates[(idx + 1) % candidates.length]!.id;
}

/**
 * Generates the next valid cricket delivery draft from the current scoreboard snapshot.
 * Automatically handles:
 * - Innings 1 -> Innings 2 rollover
 * - Completed match -> cycle + 1 rollover
 * - No consecutive overs by the same bowler
 * - Realistic mix of dots, singles, doubles, 4s, 6s, wides, no-balls, byes, leg-byes, and wickets
 */
export function generateNextDelivery(
  scoreboard: ScoreboardSnapshot,
  config: MatchConfig,
  seed: number,
): DeliveryDraft {
  const rand = mulberry32(seed);

  // If current cycle completed, immediately roll over into cycle + 1, innings 1, over 1, delivery 1
  if (scoreboard.status === "completed") {
    const batTeam = config.teamA;
    const bowlTeam = config.teamB;
    const bowlerId = pickBowlerId(bowlTeam.players, 1, null);
    return buildOutcome({
      cycle: scoreboard.cycle + 1,
      innings: 1,
      overNumber: 1,
      deliveryIndex: 1,
      batterId: batTeam.players[0]!.id,
      nonStrikerId: batTeam.players[1]!.id,
      bowlerId,
      bowlingFielders: bowlTeam.players.map((p) => p.name),
      rand,
    });
  }

  const innings: InningsNumber = scoreboard.currentInnings;
  const activeInn = innings === 1 ? scoreboard.innings1 : scoreboard.innings2!;
  const batTeam = innings === 1 ? config.teamA : config.teamB;
  const bowlTeam = innings === 1 ? config.teamB : config.teamA;

  const overNumber = activeInn.currentOverNumber;
  const currentOverSummary = activeInn.oversSummary.find((o) => o.overNumber === overNumber);
  const deliveryIndex = (currentOverSummary?.deliveries.length ?? 0) + 1;

  const prevOver = activeInn.oversSummary.find((o) => o.overNumber === overNumber - 1);
  const bowlerId =
    currentOverSummary?.bowlerId ??
    pickBowlerId(bowlTeam.players, overNumber, prevOver?.bowlerId ?? null);

  const batterId = activeInn.strikerId ?? batTeam.players[0]!.id;
  const nonStrikerId = activeInn.nonStrikerId ?? batTeam.players[1]!.id;

  return buildOutcome({
    cycle: scoreboard.cycle,
    innings,
    overNumber,
    deliveryIndex,
    batterId,
    nonStrikerId,
    bowlerId,
    bowlingFielders: bowlTeam.players.map((p) => p.name),
    rand,
  });
}

function buildOutcome(params: {
  cycle: number;
  innings: InningsNumber;
  overNumber: number;
  deliveryIndex: number;
  batterId: string;
  nonStrikerId: string;
  bowlerId: string;
  bowlingFielders: string[];
  rand: () => number;
}): DeliveryDraft {
  const { rand, bowlingFielders } = params;
  const r = rand();

  let batRuns = 0;
  let extraType: ExtraType = "none";
  let extraRuns = 0;
  let isWicket = false;
  let wicketKind: WicketKind | null = null;
  let dismissedBatterId: string | null = null;
  let fielderName: string | null = null;
  let shotNote: string | null = null;

  if (r < 0.06) {
    // Wide (occasionally +1 run run)
    extraType = "wide";
    extraRuns = rand() < 0.15 ? 2 : 1;
    shotNote = extraRuns === 2 ? "wide_and_run" : "wide_down_leg";
  } else if (r < 0.09) {
    // No-ball (occasionally hit for boundary)
    extraType = "no_ball";
    extraRuns = 1;
    const hitRoll = rand();
    batRuns = hitRoll < 0.35 ? 0 : hitRoll < 0.65 ? 1 : hitRoll < 0.85 ? 4 : 6;
    shotNote = batRuns >= 4 ? "no_ball_punished" : "overstepped_no_ball";
  } else if (r < 0.12) {
    // Bye or leg-bye
    extraType = rand() < 0.5 ? "bye" : "leg_bye";
    extraRuns = rand() < 0.75 ? 1 : 2;
    shotNote = extraType === "bye" ? "keeper_fumble_bye" : "deflected_off_pads";
  } else if (r < 0.19) {
    // Wicket!
    isWicket = true;
    wicketKind = WICKET_KINDS[Math.floor(rand() * WICKET_KINDS.length)]!;
    dismissedBatterId =
      wicketKind === "run_out" && rand() < 0.3 ? params.nonStrikerId : params.batterId;
    if (wicketKind === "caught" || wicketKind === "run_out" || wicketKind === "stumped") {
      fielderName = bowlingFielders[Math.floor(rand() * bowlingFielders.length)] ?? null;
    }
    shotNote = `wicket_${wicketKind}`;
  } else if (r < 0.39) {
    batRuns = 0;
  } else if (r < 0.66) {
    batRuns = 1;
  } else if (r < 0.77) {
    batRuns = 2;
  } else if (r < 0.79) {
    batRuns = 3;
  } else if (r < 0.92) {
    batRuns = 4;
  } else {
    batRuns = 6;
  }

  if (!shotNote) {
    const pool = SHOT_NOTES_BY_RUNS[batRuns] ?? ["solid_stroke"];
    shotNote = pool[Math.floor(rand() * pool.length)] ?? "solid_stroke";
  }

  return {
    cycle: params.cycle,
    innings: params.innings,
    overNumber: params.overNumber,
    deliveryIndex: params.deliveryIndex,
    batterId: params.batterId,
    nonStrikerId: params.nonStrikerId,
    bowlerId: params.bowlerId,
    batRuns,
    extraType,
    extraRuns,
    isWicket,
    wicketKind,
    dismissedBatterId,
    fielderName,
    shotNote,
  };
}
