import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn } from 'typeorm';

@Entity('users')
export class User {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ unique: true }) email: string;
  @Column() passwordHash: string;
  @Column() businessName: string;
  @Column({ nullable: true }) phoneNumber: string;
  /**
   * What the AI voice agent is allowed to say on this company's behalf, captured
   * at onboarding and editable in Settings. Shape matches CompanyProfile in
   * python-services/llm-service (see company-profile/company-profile.types.ts):
   * { name, industry, website, description, target_customers, services[],
   *   not_services[], value_props[], pricing, proof, agent_name, cta, tone,
   *   must_not_say[], extra }. Null means the agent falls back to its generic
   * script. Facts only — the behavioural guardrails live in the LLM service so a
   * tenant cannot edit them away.
   */
  @Column({ type: 'jsonb', nullable: true }) salesProfile: Record<string, any>;
  /** False until the user finishes the onboarding wizard; the app routes them there until then. */
  @Column({ default: false }) onboardingCompleted: boolean;
  @Column({ type: 'timestamptz', nullable: true }) onboardingCompletedAt: Date;
  @Column({ default: 'active' }) status: string;
  @CreateDateColumn() createdAt: Date;
}
