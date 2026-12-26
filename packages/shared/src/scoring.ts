import {
  BALLS_PER_OVER,
  type BallRecord,
  type BatterStats,
  type BowlerStats,
  type ExtraType,
  type FallOfWicket,
  type InningsNumber,
  type InningsSnapshot,
  type MatchConfig,
  type OverSummary,
  type Partnership,
  type Player,
  type PredictionTarget,
  type ScoreboardSnapshot,
  type TeamConfig,
  type WicketKind,
} from "./schemas.js";

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function isLegalDelivery(extraType: ExtraType): boolean {
  return extraType !== "wide" && extraType !== "no_ball";
}

export function formatOvers(legalBalls: number): string {
  const safe = Math.max(0, Math.floor(legalBalls));
  const completed = Math.floor(safe / BALLS_PER_OVER);
  const rem = safe % BALLS_PER_OVER;
  return `${completed}.${rem}`;
}

export function computeRunRate(runs: number, legalBalls: number): number {
  if (legalBalls <= 0) return 0;
  return round2((runs * BALLS_PER_OVER) / legalBalls);
}

export function computeRequiredRunRate(
  target: number,
  currentRuns: number,
  legalBallsBowled: number,
  totalLegalBalls: number,
): number | null {
  const runsNeeded = target - currentRuns;
  if (runsNeeded <= 0) return 0;
  const remaining = totalLegalBalls - legalBallsBowled;
  if (remaining <= 0) return null;
  return round2((runsNeeded * BALLS_PER_OVER) / remaining);
}

export function ballTotalRuns(
  ball: Pick<BallRecord, "batRuns" | "extraRuns">,
): number {
  return ball.batRuns + ball.extraRuns;
}

/**
 * Determines whether running between the wickets swaps striker & non-striker.
 * - Normal ball: odd batRuns swaps.
 * - Bye / Leg-bye: odd extraRuns swaps.
 * - Wide: 1 penalty wide does not swap; additional runs run ((extraRuns - 1) odd) swaps.
 * - No-ball: 1 penalty does not swap; if batRuns > 0 odd batRuns swaps, else odd (extraRuns - 1) swaps.
 */
export function didRunSwapStrike(
  ball: Pick<BallRecord, "extraType" | "batRuns" | "extraRuns">,
): boolean {
  switch (ball.extraType) {
    case "none":
      return ball.batRuns % 2 === 1;
    case "bye":
    case "leg_bye":
      return ball.extraRuns % 2 === 1;
    case "wide":
      return Math.max(0, ball.extraRuns - 1) % 2 === 1;
    case "no_ball":
      if (ball.batRuns > 0) {
        return ball.batRuns % 2 === 1;
      }
      return Math.max(0, ball.extraRuns - 1) % 2 === 1;
  }
}

export function formatBallToken(
  ball: Pick<BallRecord, "batRuns" | "extraType" | "extraRuns" | "isWicket">,
): string {
  if (ball.isWicket) {
    if (ball.extraType === "no_ball") return `${ball.batRuns + ball.extraRuns}nb+W`;
    if (ball.extraType === "wide") return `${ball.extraRuns}wd+W`;
    if (ball.batRuns > 0) return `${ball.batRuns}+W`;
    return "W";
  }
  switch (ball.extraType) {
    case "wide":
      return `${ball.extraRuns}wd`;
    case "no_ball":
      return `${ball.batRuns + ball.extraRuns}nb`;
    case "bye":
      return `${ball.extraRuns}b`;
    case "leg_bye":
      return `${ball.extraRuns}lb`;
    case "none":
      return `${ball.batRuns}`;
  }
}

/**
 * Computes which (cycle, innings, over) is currently OPEN for predictions.
 *
 * Rules:
 * - An over starts at its FIRST delivery (even a wide or no-ball), locking predictions for that over.
 * - While over k < oversPerInnings is in play, open target is (cycle, innings, k + 1).
 * - While the last over (oversPerInnings) of innings 1 is in play, or innings 1 ended early -> (cycle, 2, 1).
 * - While the last over (oversPerInnings) of innings 2 is in play, or innings 2/cycle ended early -> (cycle + 1, 1, 1).
 * - Before any delivery of an innings is bowled, that innings' over 1 is open.
 */
export function getNextPredictionTarget(params: {
  cycle: number;
  innings: InningsNumber;
  startedOver: number | null; // highest over number with >= 1 delivery (incl. extras), or null if innings not started
  inningsComplete: boolean;
  oversPerInnings: number;
}): PredictionTarget {
  const { cycle, innings, startedOver, inningsComplete, oversPerInnings } = params;

  if (inningsComplete) {
    if (innings === 1) {
      return { cycle, innings: 2, over: 1 };
    }
    return { cycle: cycle + 1, innings: 1, over: 1 };
  }

  if (startedOver === null) {
    return { cycle, innings, over: 1 };
  }

  if (startedOver < oversPerInnings) {
    return { cycle, innings, over: startedOver + 1 };
  }

  // Last over of this innings has started (even via wide/no-ball)
  if (innings === 1) {
    return { cycle, innings: 2, over: 1 };
  }
  return { cycle: cycle + 1, innings: 1, over: 1 };
}

/**
 * Lists overs in an innings that were never bowled because the innings ended early.
 * Used to void pending predictions for overs that will never occur.
 */
export function getVoidedOversForInnings(params: {
  cycle: number;
  innings: InningsNumber;
  highestStartedOver: number;
  inningsComplete: boolean;
  oversPerInnings: number;
}): PredictionTarget[] {
  if (!params.inningsComplete) return [];
  const voided: PredictionTarget[] = [];
  for (let over = params.highestStartedOver + 1; over <= params.oversPerInnings; over++) {
    voided.push({
      cycle: params.cycle,
      innings: params.innings,
      over,
    });
  }
  return voided;
}

function buildDismissalText(
  kind: WicketKind,
  bowlerName: string,
  fielderName: string | null,
): string {
  switch (kind) {
    case "bowled":
      return `b ${bowlerName}`;
    case "caught":
      return fielderName ? `c ${fielderName} b ${bowlerName}` : `c & b ${bowlerName}`;
    case "lbw":
      return `lbw b ${bowlerName}`;
    case "stumped":
      return fielderName ? `st ${fielderName} b ${bowlerName}` : `st b ${bowlerName}`;
    case "hit_wicket":
      return `hit wicket b ${bowlerName}`;
    case "run_out":
      return fielderName ? `run out (${fielderName})` : "run out";
  }
}

function findPlayer(team: TeamConfig, id: string): Player {
  return (
    team.players.find((p) => p.id === id) ?? {
      id,
      name: id,
      shortName: id.slice(0, 12),
      role: "all_rounder",
    }
  );
}

interface MutableBatter {
  player: Player;
  runs: number;
  ballsFaced: number;
  fours: number;
  sixes: number;
  isOut: boolean;
  dismissal: string | null;
  battingPosition: number;
}

interface MutableBowler {
  player: Player;
  legalBalls: number;
  maidens: number;
  runsConceded: number;
  wickets: number;
  wides: number;
  noBalls: number;
}

interface MutableOver {
  overNumber: number;
  bowlerId: string;
  bowlerName: string;
  runs: number;
  bowlerRuns: number;
  wickets: number;
  legalBalls: number;
  isComplete: boolean;
  deliveries: string[];
}

function computeInnings(
  balls: readonly BallRecord[],
  battingTeam: TeamConfig,
  bowlingTeam: TeamConfig,
  innings: InningsNumber,
  oversPerInnings: number,
  maxWickets: number,
  target: number | null,
): { snapshot: InningsSnapshot; highestStartedOver: number } {
  const maxLegalBalls = oversPerInnings * BALLS_PER_OVER;
  const maxWicketsPossible = Math.min(maxWickets, Math.max(1, battingTeam.players.length - 1));

  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  let highestStartedOver = 0;

  const extras = { wides: 0, noBalls: 0, byes: 0, legByes: 0, total: 0 };
  const batterMap = new Map<string, MutableBatter>();
  const bowlerMap = new Map<string, MutableBowler>();
  const overMap = new Map<number, MutableOver>();
  const fallOfWickets: FallOfWicket[] = [];

  const ensureBatter = (id: string): MutableBatter => {
    let entry = batterMap.get(id);
    if (!entry) {
      entry = {
        player: findPlayer(battingTeam, id),
        runs: 0,
        ballsFaced: 0,
        fours: 0,
        sixes: 0,
        isOut: false,
        dismissal: null,
        battingPosition: batterMap.size + 1,
      };
      batterMap.set(id, entry);
    }
    return entry;
  };

  const ensureBowler = (id: string): MutableBowler => {
    let entry = bowlerMap.get(id);
    if (!entry) {
      entry = {
        player: findPlayer(bowlingTeam, id),
        legalBalls: 0,
        maidens: 0,
        runsConceded: 0,
        wickets: 0,
        wides: 0,
        noBalls: 0,
      };
      bowlerMap.set(id, entry);
    }
    return entry;
  };

  // Pre-seed openers if innings has no balls yet
  let strikerId: string | null = battingTeam.players[0]?.id ?? null;
  let nonStrikerId: string | null = battingTeam.players[1]?.id ?? null;
  let currentBowlerId: string | null = null;
  const dismissedIds = new Set<string>();
  const usedOrder: string[] = [];

  const trackBatterInOrder = (id: string) => {
    if (!usedOrder.includes(id)) usedOrder.push(id);
  };

  const pickNextBatter = (): string | null => {
    for (const p of battingTeam.players) {
      if (p.id !== strikerId && p.id !== nonStrikerId && !dismissedIds.has(p.id) && !usedOrder.includes(p.id)) {
        return p.id;
      }
    }
    return null;
  };

  let partnershipRuns = 0;
  let partnershipBalls = 0;
  let partnershipB1: string | null = strikerId;
  let partnershipB2: string | null = nonStrikerId;
  let highestPartnership: Partnership | null = null;

  const makePartnership = (b1: string | null, b2: string | null, pRuns: number, pBalls: number): Partnership | null => {
    if (!b1 || !b2) return null;
    const p1 = findPlayer(battingTeam, b1);
    const p2 = findPlayer(battingTeam, b2);
    return {
      runs: pRuns,
      balls: pBalls,
      batter1Id: p1.id,
      batter1Name: p1.name,
      batter2Id: p2.id,
      batter2Name: p2.name,
    };
  };

  const maybeUpdateHighestPartnership = (p: Partnership | null) => {
    if (!p) return;
    if (
      !highestPartnership ||
      p.runs > highestPartnership.runs ||
      (p.runs === highestPartnership.runs && p.balls < highestPartnership.balls)
    ) {
      highestPartnership = p;
    }
  };

  let completionReason: InningsSnapshot["completionReason"] = null;

  for (const ball of balls) {
    if (completionReason !== null) break;

    const legal = isLegalDelivery(ball.extraType);
    const total = ballTotalRuns(ball);

    highestStartedOver = Math.max(highestStartedOver, ball.overNumber);

    // Sync active crease participants with the delivery record
    strikerId = ball.batterId;
    nonStrikerId = ball.nonStrikerId;
    currentBowlerId = ball.bowlerId;
    trackBatterInOrder(ball.batterId);
    trackBatterInOrder(ball.nonStrikerId);
    if (!partnershipB1 || !partnershipB2) {
      partnershipB1 = ball.batterId;
      partnershipB2 = ball.nonStrikerId;
    }

    const batter = ensureBatter(ball.batterId);
    ensureBatter(ball.nonStrikerId);
    const bowler = ensureBowler(ball.bowlerId);

    // Team runs
    runs += total;

    // Batter stats: wides do NOT count as balls faced; no-balls DO count
    batter.runs += ball.batRuns;
    if (ball.extraType !== "wide") {
      batter.ballsFaced += 1;
    }
    if (ball.batRuns === 4) batter.fours += 1;
    if (ball.batRuns === 6) batter.sixes += 1;

    // Extras & bowler runs conceded
    // Byes & leg-byes do NOT count against bowler; wides & no-balls DO count
    let bowlerRunsForBall = ball.batRuns;
    switch (ball.extraType) {
      case "wide":
        extras.wides += ball.extraRuns;
        extras.total += ball.extraRuns;
        bowler.wides += ball.extraRuns;
        bowlerRunsForBall = ball.extraRuns;
        break;
      case "no_ball":
        extras.noBalls += 1;
        if (ball.extraRuns > 1) {
          extras.byes += ball.extraRuns - 1;
        }
        extras.total += ball.extraRuns;
        bowler.noBalls += 1;
        // No-ball penalty (1) + bat runs are conceded by bowler; extra byes beyond penalty are not
        bowlerRunsForBall = ball.batRuns + 1;
        break;
      case "bye":
        extras.byes += ball.extraRuns;
        extras.total += ball.extraRuns;
        bowlerRunsForBall = 0;
        break;
      case "leg_bye":
        extras.legByes += ball.extraRuns;
        extras.total += ball.extraRuns;
        bowlerRunsForBall = 0;
        break;
      case "none":
        break;
    }
    bowler.runsConceded += bowlerRunsForBall;

    // Legal ball counters
    if (legal) {
      legalBalls += 1;
      bowler.legalBalls += 1;
    }

    // Over summary tracking
    let over = overMap.get(ball.overNumber);
    if (!over) {
      over = {
        overNumber: ball.overNumber,
        bowlerId: bowler.player.id,
        bowlerName: bowler.player.name,
        runs: 0,
        bowlerRuns: 0,
        wickets: 0,
        legalBalls: 0,
        isComplete: false,
        deliveries: [],
      };
      overMap.set(ball.overNumber, over);
    }
    over.runs += total;
    over.bowlerRuns += bowlerRunsForBall;
    if (legal) {
      over.legalBalls += 1;
    }
    over.deliveries.push(formatBallToken(ball));

    // Partnership tracking
    partnershipRuns += total;
    if (ball.extraType !== "wide") {
      partnershipBalls += 1;
    }

    // Wicket handling
    if (ball.isWicket) {
      wickets += 1;
      over.wickets += 1;
      const kind: WicketKind = ball.wicketKind ?? "bowled";
      const dismissedId = ball.dismissedBatterId ?? ball.batterId;
      const dismissedBatter = ensureBatter(dismissedId);
      dismissedBatter.isOut = true;
      dismissedBatter.dismissal = buildDismissalText(kind, bowler.player.name, ball.fielderName);
      dismissedIds.add(dismissedId);

      // Run-outs do NOT credit the bowler
      if (kind !== "run_out") {
        bowler.wickets += 1;
      }

      fallOfWickets.push({
        wicketNumber: wickets,
        score: runs,
        overs: formatOvers(legalBalls),
        batterId: dismissedBatter.player.id,
        batterName: dismissedBatter.player.name,
        kind,
        bowlerName: bowler.player.name,
        fielderName: ball.fielderName,
      });

      const finishedPartnership = makePartnership(
        partnershipB1,
        partnershipB2,
        partnershipRuns,
        partnershipBalls,
      );
      maybeUpdateHighestPartnership(finishedPartnership);
      partnershipRuns = 0;
      partnershipBalls = 0;

      // Replace dismissed batter (ICC 2022 Law 18.11: new batter takes strike unless end of over)
      const incoming = pickNextBatter();
      if (dismissedId === strikerId) {
        strikerId = incoming;
      } else if (dismissedId === nonStrikerId) {
        nonStrikerId = incoming;
      }
      if (incoming) {
        trackBatterInOrder(incoming);
      }
      partnershipB1 = strikerId;
      partnershipB2 = nonStrikerId;
    } else if (didRunSwapStrike(ball)) {
      const tmp = strikerId;
      strikerId = nonStrikerId;
      nonStrikerId = tmp;
    }

    // End of over check (6th legal ball)
    if (legal && over.legalBalls === BALLS_PER_OVER) {
      over.isComplete = true;
      if (over.bowlerRuns === 0) {
        bowler.maidens += 1;
      }
      // Swap strike at end of over
      const tmp = strikerId;
      strikerId = nonStrikerId;
      nonStrikerId = tmp;
    }

    // Check innings completion conditions (in cricket priority order)
    if (target !== null && runs >= target) {
      completionReason = "target_chased";
      over.isComplete = true;
    } else if (wickets >= maxWicketsPossible) {
      completionReason = "all_out";
      over.isComplete = true;
    } else if (legalBalls >= maxLegalBalls) {
      completionReason = "overs_complete";
      over.isComplete = true;
    }
  }

  const activePartnership =
    wickets < maxWicketsPossible
      ? makePartnership(partnershipB1, partnershipB2, partnershipRuns, partnershipBalls)
      : null;
  if (activePartnership) {
    maybeUpdateHighestPartnership(activePartnership);
  }

  const batters: BatterStats[] = Array.from(batterMap.values())
    .sort((a, b) => a.battingPosition - b.battingPosition)
    .map((b) => ({
      playerId: b.player.id,
      name: b.player.name,
      shortName: b.player.shortName,
      runs: b.runs,
      ballsFaced: b.ballsFaced,
      fours: b.fours,
      sixes: b.sixes,
      strikeRate: b.ballsFaced > 0 ? round2((b.runs * 100) / b.ballsFaced) : 0,
      isOut: b.isOut,
      dismissal: b.dismissal,
      battingPosition: b.battingPosition,
    }));

  const bowlers: BowlerStats[] = Array.from(bowlerMap.values()).map((bw) => ({
    playerId: bw.player.id,
    name: bw.player.name,
    shortName: bw.player.shortName,
    legalBalls: bw.legalBalls,
    overs: formatOvers(bw.legalBalls),
    maidens: bw.maidens,
    runsConceded: bw.runsConceded,
    wickets: bw.wickets,
    wides: bw.wides,
    noBalls: bw.noBalls,
    economy: computeRunRate(bw.runsConceded, bw.legalBalls),
  }));

  const oversSummary: OverSummary[] = Array.from(overMap.values())
    .sort((a, b) => a.overNumber - b.overNumber)
    .map(({ bowlerRuns: _ignored, ...rest }) => rest);

  const isComplete = completionReason !== null;
  const currentOverObj = highestStartedOver > 0 ? overMap.get(highestStartedOver) : undefined;
  const currentOverNumber =
    highestStartedOver === 0
      ? 1
      : currentOverObj?.isComplete && !isComplete
        ? highestStartedOver + 1
        : highestStartedOver;
  const currentOverStarted =
    highestStartedOver > 0 && currentOverNumber === highestStartedOver;

  const requiredRunRate =
    target !== null
      ? computeRequiredRunRate(target, runs, legalBalls, maxLegalBalls)
      : null;

  return {
    highestStartedOver,
    snapshot: {
      innings,
      battingTeamId: battingTeam.id,
      battingTeamName: battingTeam.name,
      battingTeamShort: battingTeam.shortName,
      bowlingTeamId: bowlingTeam.id,
      bowlingTeamName: bowlingTeam.name,
      bowlingTeamShort: bowlingTeam.shortName,
      runs,
      wickets,
      legalBalls,
      overs: formatOvers(legalBalls),
      runRate: computeRunRate(runs, legalBalls),
      target,
      requiredRunRate,
      extras,
      isComplete,
      completionReason,
      currentOverNumber,
      currentOverStarted,
      strikerId,
      nonStrikerId,
      currentBowlerId,
      batters,
      bowlers,
      fallOfWickets,
      currentPartnership: activePartnership,
      highestPartnership,
      oversSummary,
    },
  };
}

/**
 * Pure, deterministic scorecard derivation from stored balls.
 * - Filters strictly to `ball.cycle === cycle` (loop trap isolation).
 * - Does not mutate the input array.
 * - Sorts by `seq ASC` for replay safety.
 */
export function computeScorecard(
  allBalls: readonly BallRecord[],
  config: MatchConfig,
  cycle: number,
): ScoreboardSnapshot {
  const cycleBalls = allBalls
    .filter((b) => b.matchId === config.matchId && b.cycle === cycle)
    .slice()
    .sort((a, b) => a.seq - b.seq);

  const inn1Balls = cycleBalls.filter((b) => b.innings === 1);
  const inn2Balls = cycleBalls.filter((b) => b.innings === 2);

  const inn1Result = computeInnings(
    inn1Balls,
    config.teamA,
    config.teamB,
    1,
    config.oversPerInnings,
    config.maxWickets,
    null,
  );

  const voidedOvers: PredictionTarget[] = [
    ...getVoidedOversForInnings({
      cycle,
      innings: 1,
      highestStartedOver: inn1Result.highestStartedOver,
      inningsComplete: inn1Result.snapshot.isComplete,
      oversPerInnings: config.oversPerInnings,
    }),
  ];

  let inn2Result: ReturnType<typeof computeInnings> | null = null;
  if (inn1Result.snapshot.isComplete) {
    const target = inn1Result.snapshot.runs + 1;
    inn2Result = computeInnings(
      inn2Balls,
      config.teamB,
      config.teamA,
      2,
      config.oversPerInnings,
      config.maxWickets,
      target,
    );
    voidedOvers.push(
      ...getVoidedOversForInnings({
        cycle,
        innings: 2,
        highestStartedOver: inn2Result.highestStartedOver,
        inningsComplete: inn2Result.snapshot.isComplete,
        oversPerInnings: config.oversPerInnings,
      }),
    );
  }

  let status: ScoreboardSnapshot["status"] = "scheduled";
  let resultText: string | null = null;
  let winnerTeamId: string | null = null;

  if (cycleBalls.length > 0) {
    status = "live";
  }

  const currentInnings: InningsNumber = inn1Result.snapshot.isComplete ? 2 : 1;

  if (inn2Result?.snapshot.isComplete) {
    status = "completed";
    const s1 = inn1Result.snapshot.runs;
    const s2 = inn2Result.snapshot.runs;
    if (s2 > s1) {
      const wicketsLeft = Math.max(
        1,
        Math.min(config.maxWickets, config.teamB.players.length - 1) -
          inn2Result.snapshot.wickets,
      );
      winnerTeamId = config.teamB.id;
      resultText = `${config.teamB.name} won by ${wicketsLeft} wicket${wicketsLeft === 1 ? "" : "s"}`;
    } else if (s1 > s2) {
      const margin = s1 - s2;
      winnerTeamId = config.teamA.id;
      resultText = `${config.teamA.name} won by ${margin} run${margin === 1 ? "" : "s"}`;
    } else {
      resultText = "Match tied";
    }
  }

  const openTarget: PredictionTarget =
    inn2Result !== null
      ? getNextPredictionTarget({
          cycle,
          innings: 2,
          startedOver:
            inn2Result.highestStartedOver > 0 ? inn2Result.highestStartedOver : null,
          inningsComplete: inn2Result.snapshot.isComplete,
          oversPerInnings: config.oversPerInnings,
        })
      : getNextPredictionTarget({
          cycle,
          innings: 1,
          startedOver:
            inn1Result.highestStartedOver > 0 ? inn1Result.highestStartedOver : null,
          inningsComplete: inn1Result.snapshot.isComplete,
          oversPerInnings: config.oversPerInnings,
        });

  const lastSeq =
    cycleBalls.length > 0 ? cycleBalls[cycleBalls.length - 1]!.seq : 0;

  return {
    matchId: config.matchId,
    cycle,
    oversPerInnings: config.oversPerInnings,
    maxWickets: config.maxWickets,
    currentInnings,
    status,
    resultText,
    winnerTeamId,
    innings1: inn1Result.snapshot,
    innings2: inn2Result ? inn2Result.snapshot : null,
    openTarget,
    voidedOvers,
    lastSeq,
  };
}
