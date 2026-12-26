import { DEFAULT_MAX_WICKETS, DEFAULT_OVERS_PER_INNINGS, type MatchConfig } from "@krikbuzz/shared";
import type pg from "pg";

export function buildDemoMatchConfig(oversPerInnings = DEFAULT_OVERS_PER_INNINGS): MatchConfig {
  return {
    matchId: "demo",
    title: "Mumbai Mavericks vs Bengaluru Blazers",
    venue: "Wankhede Floodlight Arena",
    oversPerInnings,
    maxWickets: DEFAULT_MAX_WICKETS,
    teamA: {
      id: "mum",
      name: "Mumbai Mavericks",
      shortName: "MUM",
      players: [
        { id: "mum-1", name: "Rohan Sharma", shortName: "R Sharma", role: "batter" },
        { id: "mum-2", name: "Ishan Kulkarni", shortName: "I Kulkarni", role: "keeper" },
        { id: "mum-3", name: "Surya Nair", shortName: "S Nair", role: "batter" },
        { id: "mum-4", name: "Tilak Verma", shortName: "T Verma", role: "batter" },
        { id: "mum-5", name: "Hardik Desai", shortName: "H Desai", role: "all_rounder" },
        { id: "mum-6", name: "Nehal Joshi", shortName: "N Joshi", role: "all_rounder" },
        { id: "mum-7", name: "Tim Patel", shortName: "T Patel", role: "all_rounder" },
        { id: "mum-8", name: "Piyush Iyer", shortName: "P Iyer", role: "bowler" },
        { id: "mum-9", name: "Jasprit Rao", shortName: "J Rao", role: "bowler" },
        { id: "mum-10", name: "Akash Madhwal", shortName: "A Madhwal", role: "bowler" },
        { id: "mum-11", name: "Trent Menon", shortName: "T Menon", role: "bowler" },
      ],
    },
    teamB: {
      id: "blr",
      name: "Bengaluru Blazers",
      shortName: "BLR",
      players: [
        { id: "blr-1", name: "Virat Kapoor", shortName: "V Kapoor", role: "batter" },
        { id: "blr-2", name: "Faf Sen", shortName: "F Sen", role: "batter" },
        { id: "blr-3", name: "Rajat Bhat", shortName: "R Bhat", role: "batter" },
        { id: "blr-4", name: "Glenn Gowda", shortName: "G Gowda", role: "all_rounder" },
        { id: "blr-5", name: "Dinesh Hegde", shortName: "D Hegde", role: "keeper" },
        { id: "blr-6", name: "Mahipal Reddy", shortName: "M Reddy", role: "all_rounder" },
        { id: "blr-7", name: "Shahbaz Khan", shortName: "S Khan", role: "all_rounder" },
        { id: "blr-8", name: "Harshal Shetty", shortName: "H Shetty", role: "bowler" },
        { id: "blr-9", name: "Mohammed Siraj", shortName: "M Siraj", role: "bowler" },
        { id: "blr-10", name: "Yash Dayal", shortName: "Y Dayal", role: "bowler" },
        { id: "blr-11", name: "Vyshak Kumar", shortName: "V Kumar", role: "bowler" },
      ],
    },
  };
}

export async function seedDemoMatch(
  pool: pg.Pool,
  oversPerInnings = DEFAULT_OVERS_PER_INNINGS,
): Promise<MatchConfig> {
  const cfg = buildDemoMatchConfig(oversPerInnings);
  await pool.query(
    `INSERT INTO matches (id, title, team_a, team_b, status, overs_per_innings, config_json)
     VALUES ($1, $2, $3, $4, 'scheduled', $5, $6::jsonb)
     ON CONFLICT (id) DO NOTHING`,
    [
      cfg.matchId,
      cfg.title,
      cfg.teamA.name,
      cfg.teamB.name,
      cfg.oversPerInnings,
      JSON.stringify(cfg),
    ],
  );
  return cfg;
}
