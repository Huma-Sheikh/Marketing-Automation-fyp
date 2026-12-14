import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, ManyToOne, JoinColumn } from 'typeorm';
import { User } from './user.entity';
@Entity('leads')
export class Lead {
  @PrimaryGeneratedColumn('uuid') id: string;
  @ManyToOne(() => User, { eager: false, nullable: true }) @JoinColumn({ name: 'userId' }) user: User;
  @Column({ nullable: true }) userId: string;
  @Column({ nullable: true }) firstName: string;
  @Column({ nullable: true }) lastName: string;
  @Column({ nullable: true }) email: string;
  @Column({ nullable: true }) phone: string;
  @Column({ nullable: true }) company: string;
  @Column({ nullable: true }) jobTitle: string;
  @Column({ nullable: true }) location: string;
  @Column({ nullable: true }) website: string;
  @Column({ nullable: true }) sourceplatform: string;
  @Column({ type: 'float', default: 0 }) score: number;
  @Column({ default: 'new' }) status: string;
  @Column({ type: 'jsonb', nullable: true }) rawData: object;
  /**
   * What the AI captured on calls with this lead, keyed by the campaign's
   * collect fields: { budget: { label: 'Budget', value: '...' }, ... }.
   * Merged across calls; a later call only overwrites a field it actually learnt.
   */
  @Column({ type: 'jsonb', nullable: true }) callData: Record<string, { label: string; value: string }>;
  @Column({ type: 'text', nullable: true }) lastCallSummary: string;
  @Column({ type: 'timestamptz', nullable: true }) lastCalledAt: Date;
  @CreateDateColumn() createdAt: Date;
}
