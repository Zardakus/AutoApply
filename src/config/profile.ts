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
    minMonthlyBRL: z.number().positive().optional(),
    maxMonthlyBRL: z.number().positive().optional(),
    juniorMonthlyBRL: z.number().positive().optional(),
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
export const RESUME_PT_PATH = path.resolve(process.cwd(), 'data', 'resume-pt.pdf');
export const RESUME_EN_PATH = path.resolve(process.cwd(), 'data', 'resume-en.pdf');
export const COVER_LETTER_PT_PATH = path.resolve(process.cwd(), 'data', 'cover-letter-pt.pdf');
export const COVER_LETTER_EN_PATH = path.resolve(process.cwd(), 'data', 'cover-letter-en.pdf');
export const PROFILE_JSON_PATH = path.resolve(process.cwd(), 'data', 'profile.json');

export type JobLanguage = 'pt' | 'en';

export function getResumePath(lang: JobLanguage): string {
  if (lang === 'en' && fs.existsSync(RESUME_EN_PATH)) {
    return RESUME_EN_PATH;
  }
  if (fs.existsSync(RESUME_PT_PATH)) {
    return RESUME_PT_PATH;
  }
  return RESUME_PATH;
}

export function getCoverLetterPath(lang: JobLanguage): string | null {
  const candidate = lang === 'en' ? COVER_LETTER_EN_PATH : COVER_LETTER_PT_PATH;
  return fs.existsSync(candidate) ? candidate : null;
}

export function loadProfile(): CandidateProfile {
  if (!fs.existsSync(PROFILE_JSON_PATH)) {
    throw new Error(`Arquivo de perfil não encontrado em ${PROFILE_JSON_PATH}`);
  }
  const raw = JSON.parse(fs.readFileSync(PROFILE_JSON_PATH, 'utf-8'));
  return ProfileSchema.parse(raw);
}
