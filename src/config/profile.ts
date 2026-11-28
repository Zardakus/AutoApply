import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const ProfileSchema = z.object({
  fullName: z.string().min(1),
  email: z.string().email(),
  phoneCountryCode: z.string().min(1),
  phoneNumber: z.string().min(8),
  city: z.string().min(1),
  state: z.string().min(1),
  country: z.string().min(1),
  linkedinUrl: z.string().url(),
  githubUrl: z.string().url().optional(),
  targetRoles: z.array(z.string().min(1)).min(1),
  totalExperienceYears: z.number().min(0),
  educationLevel: z.string().min(1),
  experienceYearsBySkill: z.record(z.string(), z.number().min(0)),
  compensation: z.object({
    monthlyBRL: z.number().positive(),
    contractTypes: z.array(z.string().min(1)).min(1),
  }),
  noticePeriodDays: z.number().int().min(0),
  workAuthorization: z.object({
    brazil: z.boolean(),
    requiresSponsorship: z.boolean(),
  }),
  englishLevel: z.string().min(1),
  fixedAnswers: z.record(z.string(), z.string()),
});

export type CandidateProfile = z.infer<typeof ProfileSchema>;

export const RESUME_PATH = path.resolve(process.cwd(), 'data', 'resume.pdf');
export const PROFILE_JSON_PATH = path.resolve(process.cwd(), 'data', 'profile.json');

export function loadProfile(): CandidateProfile {
  if (!fs.existsSync(PROFILE_JSON_PATH)) {
    throw new Error(`Arquivo de perfil não encontrado em ${PROFILE_JSON_PATH}`);
  }
  const raw = JSON.parse(fs.readFileSync(PROFILE_JSON_PATH, 'utf-8'));
  return ProfileSchema.parse(raw);
}
