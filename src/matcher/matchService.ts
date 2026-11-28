import { z } from 'zod';
import type { CandidateProfile } from '../config/profile.js';
import { callGeminiJson } from './llmClient.js';
import { buildMatchPrompt } from './prompt.js';

export const MatchResultSchema = z.object({
  score: z.number().int().min(0).max(100),
  matchedSkills: z.array(z.string()),
  missingSkills: z.array(z.string()),
  reason: z.string().max(300),
});

export type MatchResult = z.infer<typeof MatchResultSchema>;

export async function evaluateJobMatch(
  profile: CandidateProfile,
  job: { title: string; company: string; location: string | null; description: string }
): Promise<MatchResult> {
  const prompt = buildMatchPrompt(profile, job);
  return callGeminiJson(prompt, MatchResultSchema, 1);
}
