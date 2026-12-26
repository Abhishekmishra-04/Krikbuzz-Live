import { DEFAULT_MAX_WICKETS, DEFAULT_OVERS_PER_INNINGS, type MatchConfig } from "@krikbuzz/shared";
import type pg from "pg";

/**
 * Fully fictional T20 team rosters for the looping `demo` match.
 */
export function buildDemoMatchConfig(oversPerInnings = DEFAULT_OVERS_PER_INNINGS): MatchConfig {
  return {
    matchId: "demo",
    title: "Mumbai Mavericks vs Bengaluru Blazers",
    venue: "Harbourline Floodlight Ground",
    oversPerInnings,
    maxWickets: DEFAULT_MAX_WICKETS,
    teamA: {
      id: "mum",
      name: "Mumbai Mavericks",
      shortName: "MUM",
      players: [
        { id: "mum-1", name: "Aarav Deshmukh", shortName: "A Deshmukh", role: "batter" },
        { id: "mum-2", name: "Kabir Joshi", shortName: "K Joshi", role: "keeper" },
        { id: "mum-3", name: "Raghav Kulkarni", shortName: "R Kulkarni", role: "batter" },
        { id: "mum-4", name: "Devansh Sawant", shortName: "D Sawant", role: "batter" },
        { id: "mum-5", name: "Nikhil Rane", shortName: "N Rane", role: "all_rounder" },
        { id: "mum-6", name: "Samar Bhosale", shortName: "S Bhosale", role: "all_rounder" },
        { id: "mum-7", name: "Pranav Gokhale", shortName: "P Gokhale", role: "all_rounder" },
        { id: "mum-8", name: "Tejas Naik", shortName: "T Naik", role: "bowler" },
        { id: "mum-9", name: "Varun Shinde", shortName: "V Shinde", role: "bowler" },
        { id: "mum-10", name: "Kunal More", shortName: "K More", role: "bowler" },
        { id: "mum-11", name: "Omkar Pawar", shortName: "O Pawar", role: "bowler" },
      ],
    },
    teamB: {
      id: "blr",
      name: "Bengaluru Blazers",
      shortName: "BLR",
      players: [
        { id: "blr-1", name: "Vikram Shetty", shortName: "V Shetty", role: "batter" },
        { id: "blr-2", name: "Tanmay Hegde", shortName: "T Hegde", role: "batter" },
        { id: "blr-3", name: "Sidharth Alva", shortName: "S Alva", role: "batter" },
        { id: "blr-4", name: "Aniket Murthy", shortName: "A Murthy", role: "all_rounder" },
        { id: "blr-5", name: "Prateek Kamath", shortName: "P Kamath", role: "keeper" },
        { id: "blr-6", name: "Harshith Gowda", shortName: "H Gowda", role: "all_rounder" },
        { id: "blr-7", name: "Kiran Nayak", shortName: "K Nayak", role: "all_rounder" },
        { id: "blr-8", name: "Darshan Pai", shortName: "D Pai", role: "bowler" },
        { id: "blr-9", name: "Suhas Acharya", shortName: "S Acharya", role: "bowler" },
        { id: "blr-10", name: "Chetan Shenoy", shortName: "C Shenoy", role: "bowler" },
        { id: "blr-11", name: "Adithya Bhat", shortName: "A Bhat", role: "bowler" },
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
     ON CONFLICT (id) DO UPDATE
       SET title = EXCLUDED.title,
           team_a = EXCLUDED.team_a,
           team_b = EXCLUDED.team_b,
           config_json = EXCLUDED.config_json`,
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
