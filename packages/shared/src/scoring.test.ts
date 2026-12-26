import { describe, expect, it } from "vitest";
import {
  type BallRecord,
  type MatchConfig,
  bucketForRuns,
  computeRequiredRunRate,
  computeRunRate,
  computeScorecard,
  didRunSwapStrike,
  formatOvers,
  getNextPredictionTarget,
  isLegalDelivery,
  predictionRequestSchema,
  scorePrediction,
  serverWsMessageSchema,
  signupRequestSchema,
} from "./index.js";

function makeTeam(id: string, name: string, shortName: string, count = 11) {
  return {
    id,
    name,
    shortName,
    players: Array.from({ length: count }, (_, i) => ({
      id: `${id}-p${i + 1}`,
      name: `${shortName} Player ${i + 1}`,
      shortName: `${shortName}${i + 1}`,
      role: (i === 0 ? "keeper" : i < 6 ? "batter" : "bowler") as
        | "keeper"
        | "batter"
        | "bowler",
    })),
  };
}

const config: MatchConfig = {
  matchId: "demo",
  title: "Mumbai Mavericks vs Bengaluru Blazers",
  venue: "Wankhede Floodlight Arena",
  oversPerInnings: 6,
  maxWickets: 10,
  teamA: makeTeam("team-a", "Mumbai Mavericks", "MM"),
  teamB: makeTeam("team-b", "Bengaluru Blazers", "BB"),
};

function makeBall(
  seq: number,
  overrides: Partial<BallRecord> & Pick<BallRecord, "innings" | "overNumber" | "deliveryIndex">,
): BallRecord {
  const isInn1 = overrides.innings === 1;
  const batTeam = isInn1 ? config.teamA : config.teamB;
  const bowlTeam = isInn1 ? config.teamB : config.teamA;
  return {
    matchId: "demo",
    seq,
    cycle: 1,
    batterId: batTeam.players[0]!.id,
    nonStrikerId: batTeam.players[1]!.id,
    bowlerId: bowlTeam.players[10]!.id,
    batRuns: 0,
    extraType: "none",
    extraRuns: 0,
    isWicket: false,
    wicketKind: null,
    dismissedBatterId: null,
    fielderName: null,
    shotNote: null,
    createdAt: `2026-12-27T00:00:${String(seq % 60).padStart(2, "0")}.000Z`,
    ...overrides,
  };
}

/** Plays out N legal dot balls for an innings cleanly across overs. */
function buildLegalBalls(params: {
  startSeq: number;
  cycle: number;
  innings: 1 | 2;
  startOver: number;
  runsPerBall: number[];
  bowlerOffset?: number;
}): BallRecord[] {
  const batTeam = params.innings === 1 ? config.teamA : config.teamB;
  const bowlTeam = params.innings === 1 ? config.teamB : config.teamA;
  let seq = params.startSeq;
  let over = params.startOver;
  let delivery = 1;
  let striker = batTeam.players[0]!.id;
  let nonStriker = batTeam.players[1]!.id;
  const balls: BallRecord[] = [];

  for (const r of params.runsPerBall) {
    const bowlerIdx =
      10 - ((over - 1 + (params.bowlerOffset ?? 0)) % 5);
    const ball = makeBall(seq++, {
      cycle: params.cycle,
      innings: params.innings,
      overNumber: over,
      deliveryIndex: delivery,
      batterId: striker,
      nonStrikerId: nonStriker,
      bowlerId: bowlTeam.players[bowlerIdx]!.id,
      batRuns: r,
    });
    balls.push(ball);
    if (r % 2 === 1) {
      [striker, nonStriker] = [nonStriker, striker];
    }
    if (delivery === 6) {
      [striker, nonStriker] = [nonStriker, striker];
      over += 1;
      delivery = 1;
    } else {
      delivery += 1;
    }
  }
  return balls;
}

describe("Basic helpers", () => {
  it("formats overs and computes run rates safely", () => {
    expect(formatOvers(0)).toBe("0.0");
    expect(formatOvers(1)).toBe("0.1");
    expect(formatOvers(6)).toBe("1.0");
    expect(formatOvers(22)).toBe("3.4");
    expect(computeRunRate(0, 0)).toBe(0);
    expect(computeRunRate(10, 6)).toBe(10);
    expect(computeRunRate(35, 18)).toBe(11.67);
    expect(computeRequiredRunRate(50, 50, 12, 36)).toBe(0);
    expect(computeRequiredRunRate(50, 26, 24, 36)).toBe(12);
    expect(computeRequiredRunRate(50, 40, 36, 36)).toBeNull();
  });

  it("identifies legal vs illegal deliveries accurately", () => {
    expect(isLegalDelivery("none")).toBe(true);
    expect(isLegalDelivery("bye")).toBe(true);
    expect(isLegalDelivery("leg_bye")).toBe(true);
    expect(isLegalDelivery("wide")).toBe(false);
    expect(isLegalDelivery("no_ball")).toBe(false);
  });

  it("buckets runs and scores predictions (10 exact, 3 adjacent, 0 miss)", () => {
    expect(bucketForRuns(0)).toBe("0-5");
    expect(bucketForRuns(5)).toBe("0-5");
    expect(bucketForRuns(6)).toBe("6-10");
    expect(bucketForRuns(10)).toBe("6-10");
    expect(bucketForRuns(11)).toBe("11+");
    expect(bucketForRuns(24)).toBe("11+");

    expect(scorePrediction("0-5", 4)).toEqual({ points: 10, outcome: "exact" });
    expect(scorePrediction("0-5", 7)).toEqual({ points: 3, outcome: "adjacent" });
    expect(scorePrediction("0-5", 12)).toEqual({ points: 0, outcome: "miss" });
    expect(scorePrediction("6-10", 3)).toEqual({ points: 3, outcome: "adjacent" });
    expect(scorePrediction("6-10", 14)).toEqual({ points: 3, outcome: "adjacent" });
    expect(scorePrediction("11+", 8)).toEqual({ points: 3, outcome: "adjacent" });
    expect(scorePrediction("11+", 2)).toEqual({ points: 0, outcome: "miss" });
  });
});

describe("Extras: wides, no-balls, byes, leg-byes", () => {
  it("handles wides: illegal, +extra to team and bowler, not ball faced, wide+1 rotates", () => {
    expect(didRunSwapStrike({ extraType: "wide", batRuns: 0, extraRuns: 1 })).toBe(false);
    expect(didRunSwapStrike({ extraType: "wide", batRuns: 0, extraRuns: 2 })).toBe(true);

    const balls: BallRecord[] = [
      // Plain wide on ball 1 of over 1 -> immediately starts over 1!
      makeBall(1, { innings: 1, overNumber: 1, deliveryIndex: 1, extraType: "wide", extraRuns: 1 }),
      // Wide + 1 run taken (2 wides) -> rotates strike
      makeBall(2, { innings: 1, overNumber: 1, deliveryIndex: 2, extraType: "wide", extraRuns: 2 }),
      // After rotation, p2 faces legal dot
      makeBall(3, {
        innings: 1,
        overNumber: 1,
        deliveryIndex: 3,
        batterId: config.teamA.players[1]!.id,
        nonStrikerId: config.teamA.players[0]!.id,
        batRuns: 4,
      }),
    ];

    const sc = computeScorecard(balls, config, 1);
    expect(sc.innings1.runs).toBe(7); // 1 + 2 + 4
    expect(sc.innings1.legalBalls).toBe(1);
    expect(sc.innings1.overs).toBe("0.1");
    expect(sc.innings1.extras).toEqual({
      wides: 3,
      noBalls: 0,
      byes: 0,
      legByes: 0,
      total: 3,
    });
    expect(sc.innings1.runRate).toBe(42); // 7 * 6 / 1
    expect(sc.innings1.currentOverStarted).toBe(true);
    // Over 1 started at delivery 1 (wide), so open prediction target MUST be over 2!
    expect(sc.openTarget).toEqual({ cycle: 1, innings: 1, over: 2 });

    const p1 = sc.innings1.batters.find((b) => b.playerId === "team-a-p1")!;
    const p2 = sc.innings1.batters.find((b) => b.playerId === "team-a-p2")!;
    expect(p1.ballsFaced).toBe(0); // wides don't count as balls faced
    expect(p2.runs).toBe(4);
    expect(p2.ballsFaced).toBe(1);

    const bowler = sc.innings1.bowlers[0]!;
    expect(bowler.legalBalls).toBe(1);
    expect(bowler.wides).toBe(3);
    expect(bowler.runsConceded).toBe(7); // wides count against bowler
  });

  it("handles no-balls: illegal, counts as ball faced, bat runs + penalty charged to bowler, rotation rules", () => {
    expect(didRunSwapStrike({ extraType: "no_ball", batRuns: 0, extraRuns: 1 })).toBe(false);
    expect(didRunSwapStrike({ extraType: "no_ball", batRuns: 1, extraRuns: 1 })).toBe(true);
    expect(didRunSwapStrike({ extraType: "no_ball", batRuns: 2, extraRuns: 1 })).toBe(false);
    expect(didRunSwapStrike({ extraType: "no_ball", batRuns: 0, extraRuns: 2 })).toBe(true); // nb + 1 bye

    const balls: BallRecord[] = [
      // Plain no-ball + 4 off bat
      makeBall(1, {
        innings: 1,
        overNumber: 1,
        deliveryIndex: 1,
        extraType: "no_ball",
        extraRuns: 1,
        batRuns: 4,
      }),
      // No-ball + 2 byes (extraRuns=3: 1 penalty + 2 byes)
      makeBall(2, {
        innings: 1,
        overNumber: 1,
        deliveryIndex: 2,
        extraType: "no_ball",
        extraRuns: 3,
        batRuns: 0,
      }),
    ];

    const sc = computeScorecard(balls, config, 1);
    expect(sc.innings1.runs).toBe(8); // 5 + 3
    expect(sc.innings1.legalBalls).toBe(0);
    expect(sc.innings1.overs).toBe("0.0");
    expect(sc.innings1.extras).toEqual({
      wides: 0,
      noBalls: 2,
      byes: 2,
      legByes: 0,
      total: 4,
    });
    expect(sc.innings1.currentOverStarted).toBe(true);
    expect(sc.openTarget).toEqual({ cycle: 1, innings: 1, over: 2 });

    const p1 = sc.innings1.batters.find((b) => b.playerId === "team-a-p1")!;
    expect(p1.runs).toBe(4);
    expect(p1.ballsFaced).toBe(2); // no-balls DO count as balls faced
    expect(p1.fours).toBe(1);

    const bowler = sc.innings1.bowlers[0]!;
    expect(bowler.legalBalls).toBe(0);
    expect(bowler.noBalls).toBe(2);
    expect(bowler.runsConceded).toBe(6); // (4+1) + (0+1); the 2 byes are NOT charged to bowler
  });

  it("handles byes and leg-byes: legal balls, not bat runs, not charged to bowler, odd swaps strike", () => {
    const balls: BallRecord[] = [
      makeBall(1, { innings: 1, overNumber: 1, deliveryIndex: 1, extraType: "bye", extraRuns: 1 }),
      makeBall(2, {
        innings: 1,
        overNumber: 1,
        deliveryIndex: 2,
        batterId: config.teamA.players[1]!.id,
        nonStrikerId: config.teamA.players[0]!.id,
        extraType: "leg_bye",
        extraRuns: 2,
      }),
    ];

    const sc = computeScorecard(balls, config, 1);
    expect(sc.innings1.runs).toBe(3);
    expect(sc.innings1.legalBalls).toBe(2);
    expect(sc.innings1.overs).toBe("0.2");
    expect(sc.innings1.extras).toEqual({
      wides: 0,
      noBalls: 0,
      byes: 1,
      legByes: 2,
      total: 3,
    });
    // After 1 bye, p2 is on strike; after 2 leg-byes, p2 remains on strike
    expect(sc.innings1.strikerId).toBe("team-a-p2");

    const bowler = sc.innings1.bowlers[0]!;
    expect(bowler.legalBalls).toBe(2);
    expect(bowler.runsConceded).toBe(0); // byes/leg-byes do not count against bowler
    expect(sc.innings1.oversSummary[0]!.runs).toBe(3); // over total DOES include extras!
  });
});

describe("Strike rotation, wickets & bowler stats", () => {
  it("rotates on odd runs, end of over, keeps striker when odd run hit on ball 6, tracks maiden & run-out", () => {
    const balls: BallRecord[] = [
      // Over 1: 1, 0, 0, 0, 0, 1 (total 2 runs; end-of-over swap puts p1 back on strike!)
      ...buildLegalBalls({
        startSeq: 1,
        cycle: 1,
        innings: 1,
        startOver: 1,
        runsPerBall: [1, 0, 0, 0, 0, 1],
      }),
    ];

    const sc1 = computeScorecard(balls, config, 1);
    expect(sc1.innings1.overs).toBe("1.0");
    // Ball 1: p1 takes 1 -> p2 on strike
    // Ball 6: p2 takes 1 -> p1 on strike, THEN end-of-over swap -> p2 on strike for over 2!
    expect(sc1.innings1.strikerId).toBe("team-a-p2");
    expect(sc1.innings1.nonStrikerId).toBe("team-a-p1");

    // Add Over 2: maiden over with a run-out of non-striker on ball 3, wicket on ball 6
    const over2: BallRecord[] = [
      makeBall(7, {
        innings: 1,
        overNumber: 2,
        deliveryIndex: 1,
        batterId: "team-a-p2",
        nonStrikerId: "team-a-p1",
        bowlerId: "team-b-p10",
      }),
      makeBall(8, {
        innings: 1,
        overNumber: 2,
        deliveryIndex: 2,
        batterId: "team-a-p2",
        nonStrikerId: "team-a-p1",
        bowlerId: "team-b-p10",
      }),
      makeBall(9, {
        innings: 1,
        overNumber: 2,
        deliveryIndex: 3,
        batterId: "team-a-p2",
        nonStrikerId: "team-a-p1",
        bowlerId: "team-b-p10",
        isWicket: true,
        wicketKind: "run_out",
        dismissedBatterId: "team-a-p1",
        fielderName: "BB Player 5",
      }),
      makeBall(10, {
        innings: 1,
        overNumber: 2,
        deliveryIndex: 4,
        batterId: "team-a-p2",
        nonStrikerId: "team-a-p3",
        bowlerId: "team-b-p10",
      }),
      makeBall(11, {
        innings: 1,
        overNumber: 2,
        deliveryIndex: 5,
        batterId: "team-a-p2",
        nonStrikerId: "team-a-p3",
        bowlerId: "team-b-p10",
      }),
      // Caught on final ball of over -> new batter p4 comes in, then end-of-over swaps p3 onto strike
      makeBall(12, {
        innings: 1,
        overNumber: 2,
        deliveryIndex: 6,
        batterId: "team-a-p2",
        nonStrikerId: "team-a-p3",
        bowlerId: "team-b-p10",
        isWicket: true,
        wicketKind: "caught",
        dismissedBatterId: "team-a-p2",
        fielderName: "BB Player 3",
      }),
    ];

    const sc2 = computeScorecard([...balls, ...over2], config, 1);
    expect(sc2.innings1.wickets).toBe(2);
    expect(sc2.innings1.overs).toBe("2.0");
    // End of over swaps incoming p4 to non-striker, leaving p3 on strike!
    expect(sc2.innings1.strikerId).toBe("team-a-p3");
    expect(sc2.innings1.nonStrikerId).toBe("team-a-p4");

    const p10 = sc2.innings1.bowlers.find((b) => b.playerId === "team-b-p10")!;
    expect(p10.maidens).toBe(1);
    expect(p10.wickets).toBe(1); // caught credited; run_out NOT credited!
    expect(p10.runsConceded).toBe(0);
    expect(sc2.innings1.fallOfWickets).toHaveLength(2);
    expect(sc2.innings1.fallOfWickets[0]!.kind).toBe("run_out");
    expect(sc2.innings1.fallOfWickets[1]!.kind).toBe("caught");
  });
});

describe("All out, successful chase, innings & cycle rollover", () => {
  it("handles all out (10 wickets) ending innings early and voiding unbowled overs", () => {
    const balls: BallRecord[] = [];
    let striker = "team-a-p1";
    let nonStriker = "team-a-p2";
    let nextBatterIdx = 2;
    let seq = 1;

    // 10 wickets across over 1 (6 balls) and over 2 (4 balls)
    for (let i = 0; i < 10; i++) {
      const overNumber = i < 6 ? 1 : 2;
      const deliveryIndex = i < 6 ? i + 1 : i - 5;
      balls.push(
        makeBall(seq++, {
          innings: 1,
          overNumber,
          deliveryIndex,
          batterId: striker,
          nonStrikerId: nonStriker,
          bowlerId: overNumber === 1 ? "team-b-p11" : "team-b-p10",
          isWicket: true,
          wicketKind: "bowled",
          dismissedBatterId: striker,
        }),
      );
      striker = config.teamA.players[nextBatterIdx++]?.id ?? striker;
      if (deliveryIndex === 6) {
        [striker, nonStriker] = [nonStriker, striker];
      }
    }

    const sc = computeScorecard(balls, config, 1);
    expect(sc.innings1.isComplete).toBe(true);
    expect(sc.innings1.completionReason).toBe("all_out");
    expect(sc.innings1.wickets).toBe(10);
    expect(sc.innings1.overs).toBe("1.4");
    expect(sc.currentInnings).toBe(2);
    expect(sc.innings2).not.toBeNull();
    expect(sc.innings2!.target).toBe(1);
    expect(sc.openTarget).toEqual({ cycle: 1, innings: 2, over: 1 });
    // Overs 3, 4, 5, 6 of innings 1 were never bowled -> MUST be voided!
    expect(sc.voidedOvers).toEqual([
      { cycle: 1, innings: 1, over: 3 },
      { cycle: 1, innings: 1, over: 4 },
      { cycle: 1, innings: 1, over: 5 },
      { cycle: 1, innings: 1, over: 6 },
    ]);
  });

  it("handles full innings 1 rollover on FIRST delivery of last over (even a wide) and successful chase in innings 2", () => {
    // Play 5 overs of innings 1 (2 runs per ball -> 60 runs? Use 1s = 30 runs)
    const inn1First5 = buildLegalBalls({
      startSeq: 1,
      cycle: 1,
      innings: 1,
      startOver: 1,
      runsPerBall: Array(30).fill(1),
    });

    // Delivery 1 of over 6 (LAST over of innings 1) is a WIDE!
    const inn1Over6Wide = makeBall(31, {
      innings: 1,
      overNumber: 6,
      deliveryIndex: 1,
      bowlerId: "team-b-p6",
      extraType: "wide",
      extraRuns: 1,
    });

    const midOver6 = computeScorecard([...inn1First5, inn1Over6Wide], config, 1);
    expect(midOver6.innings1.isComplete).toBe(false);
    expect(midOver6.innings1.overs).toBe("5.0");
    // Crucial rule: next over after last over of innings 1 is (cycle, 2, 1), locked by the wide!
    expect(midOver6.openTarget).toEqual({ cycle: 1, innings: 2, over: 1 });

    // Finish over 6 of innings 1 (6 dots -> total 31 runs, target 32)
    const inn1Over6Rest = buildLegalBalls({
      startSeq: 32,
      cycle: 1,
      innings: 1,
      startOver: 6,
      runsPerBall: [0, 0, 0, 0, 0, 0],
    }).map((b, i) => ({ ...b, deliveryIndex: i + 2 }));

    const endInn1 = computeScorecard(
      [...inn1First5, inn1Over6Wide, ...inn1Over6Rest],
      config,
      1,
    );
    expect(endInn1.innings1.isComplete).toBe(true);
    expect(endInn1.innings1.completionReason).toBe("overs_complete");
    expect(endInn1.innings1.runs).toBe(31);
    expect(endInn1.innings2!.target).toBe(32);
    expect(endInn1.openTarget).toEqual({ cycle: 1, innings: 2, over: 1 });

    // Chase target 32 in 1 over (six 6s = 36 runs, wins on ball 6!)
    const inn2Chase = buildLegalBalls({
      startSeq: 38,
      cycle: 1,
      innings: 2,
      startOver: 1,
      runsPerBall: [6, 6, 6, 6, 6, 6],
    });

    const allCycle1 = [...inn1First5, inn1Over6Wide, ...inn1Over6Rest, ...inn2Chase];
    const done = computeScorecard(allCycle1, config, 1);
    expect(done.status).toBe("completed");
    expect(done.innings2!.isComplete).toBe(true);
    expect(done.innings2!.completionReason).toBe("target_chased");
    expect(done.innings2!.runs).toBe(36);
    expect(done.winnerTeamId).toBe("team-b");
    expect(done.resultText).toBe("Bengaluru Blazers won by 10 wickets");
    // Open target advances to CYCLE 2, innings 1, over 1!
    expect(done.openTarget).toEqual({ cycle: 2, innings: 1, over: 1 });
    // Overs 2..6 of innings 2 were never bowled -> voided!
    expect(done.voidedOvers).toEqual([
      { cycle: 1, innings: 2, over: 2 },
      { cycle: 1, innings: 2, over: 3 },
      { cycle: 1, innings: 2, over: 4 },
      { cycle: 1, innings: 2, over: 5 },
      { cycle: 1, innings: 2, over: 6 },
    ]);
  });

  it("handles cycle rollover on FIRST delivery of innings 2 last over (no-ball) and isolates cycle 2 from cycle 1", () => {
    const inn1 = buildLegalBalls({
      startSeq: 1,
      cycle: 1,
      innings: 1,
      startOver: 1,
      runsPerBall: Array(36).fill(1), // 36 runs, target 37
    });
    const inn2First5 = buildLegalBalls({
      startSeq: 37,
      cycle: 1,
      innings: 2,
      startOver: 1,
      runsPerBall: Array(30).fill(0), // 0/0 after 5 overs
    });
    const inn2Over6NoBall = makeBall(67, {
      cycle: 1,
      innings: 2,
      overNumber: 6,
      deliveryIndex: 1,
      extraType: "no_ball",
      extraRuns: 1,
      batRuns: 0,
    });

    const cycle1Balls = [...inn1, ...inn2First5, inn2Over6NoBall];
    const atLastOver = computeScorecard(cycle1Balls, config, 1);
    expect(atLastOver.openTarget).toEqual({ cycle: 2, innings: 1, over: 1 });

    // Start cycle 2 with monotonic seq = 68 (never resets!)
    const cycle2Ball = makeBall(68, {
      cycle: 2,
      innings: 1,
      overNumber: 1,
      deliveryIndex: 1,
      batRuns: 6,
    });

    const cycle2Score = computeScorecard([...cycle1Balls, cycle2Ball], config, 2);
    expect(cycle2Score.cycle).toBe(2);
    expect(cycle2Score.innings1.runs).toBe(6);
    expect(cycle2Score.innings1.legalBalls).toBe(1);
    expect(cycle2Score.innings1.overs).toBe("0.1");
    expect(cycle2Score.lastSeq).toBe(68);
    expect(cycle2Score.openTarget).toEqual({ cycle: 2, innings: 1, over: 2 });
    expect(cycle2Score.status).toBe("live");
  });

  it("handles getNextPredictionTarget boundary matrix", () => {
    expect(
      getNextPredictionTarget({ cycle: 3, innings: 1, startedOver: null, inningsComplete: false, oversPerInnings: 6 }),
    ).toEqual({ cycle: 3, innings: 1, over: 1 });
    expect(
      getNextPredictionTarget({ cycle: 3, innings: 1, startedOver: 5, inningsComplete: false, oversPerInnings: 6 }),
    ).toEqual({ cycle: 3, innings: 1, over: 6 });
    expect(
      getNextPredictionTarget({ cycle: 3, innings: 1, startedOver: 6, inningsComplete: false, oversPerInnings: 6 }),
    ).toEqual({ cycle: 3, innings: 2, over: 1 });
    expect(
      getNextPredictionTarget({ cycle: 3, innings: 2, startedOver: 6, inningsComplete: false, oversPerInnings: 6 }),
    ).toEqual({ cycle: 4, innings: 1, over: 1 });
  });
});

describe("Purity, replay ordering & Zod contract schemas", () => {
  it("does not mutate input balls array and handles out-of-order replay input", () => {
    const balls = buildLegalBalls({
      startSeq: 1,
      cycle: 1,
      innings: 1,
      startOver: 1,
      runsPerBall: [4, 6, 1, 2],
    });
    const reversed = [...balls].reverse();
    const snapshotBefore = JSON.stringify(reversed);

    const sc = computeScorecard(reversed, config, 1);
    expect(JSON.stringify(reversed)).toBe(snapshotBefore);
    expect(sc.innings1.runs).toBe(13);
    expect(sc.lastSeq).toBe(4);
  });

  it("strips role from signup and validates prediction/WS schemas", () => {
    const parsedSignup = signupRequestSchema.parse({
      email: "fan@example.com",
      password: "strong-password-123",
      name: "Cricket Fan",
      role: "admin",
    });
    expect("role" in parsedSignup).toBe(false);

    expect(
      predictionRequestSchema.safeParse({ innings: 1, over: 2, bucket: "6-10" }).success,
    ).toBe(true);
    expect(
      predictionRequestSchema.safeParse({ innings: 1, over: 2, bucket: "0-6" }).success,
    ).toBe(false);

    expect(
      serverWsMessageSchema.safeParse({
        type: "commentary",
        matchId: "demo",
        seq: 12,
        text: "Crisp cover drive through the gap for four!",
        source: "template",
        ts: new Date().toISOString(),
      }).success,
    ).toBe(true);
  });
});
