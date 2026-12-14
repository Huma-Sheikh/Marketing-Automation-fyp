import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, ManyToOne, JoinColumn, Index } from 'typeorm';
import { Lead } from './lead.entity';
import { Campaign } from './campaign.entity';
@Entity('calls')
export class Call {
  @PrimaryGeneratedColumn('uuid') id: string;
  @ManyToOne(() => Lead, { eager: false, nullable: true }) @JoinColumn({ name: 'leadId' }) lead: Lead;
  @Column({ nullable: true }) leadId: string;
  @ManyToOne(() => Campaign, { eager: false, nullable: true }) @JoinColumn({ name: 'campaignId' }) campaign: Campaign;
  @Column({ nullable: true }) campaignId: string;
  @Column({ nullable: true }) twilioCallSid: string;
  /** twilio | sip_trunk | vapi — which route placed the call. */
  @Column({ default: 'twilio' }) provider: string;
  /** The provider's own call id when it is not Twilio (e.g. the Vapi call id). */
  @Index() @Column({ nullable: true }) providerCallId: string;
  /** The tenant number the call went out on; null = the platform's number. */
  @Column({ nullable: true }) phoneNumberId: string;
  @Column({ default: 'initiated' }) status: string;
  @Column({ type: 'int', default: 0 }) durationSeconds: number;
  @Column({ type: 'text', nullable: true }) transcript: string;
  @Column({ nullable: true }) outcome: string;
  @Column({ type: 'text', nullable: true }) recordingUrl: string;
  /**
   * The per-lead plan the LLM wrote before dialling (llm-service POST /script):
   * opening, call_goal, talking_points, discovery_questions, objection_handling,
   * research_summary. Kept so the live call can follow it and so the tenant can
   * see afterwards what the agent was told to do.
   */
  @Column({ type: 'jsonb', nullable: true }) script: Record<string, any>;
  /** The campaign's collect fields as filled from this call's transcript (llm-service /extract). */
  @Column({ type: 'jsonb', nullable: true }) callData: Record<string, { label: string; value: string | null }>;
  /** 2-3 sentence AI summary of the call. */
  @Column({ type: 'text', nullable: true }) summary: string;
  @CreateDateColumn() createdAt: Date;
}
