import { InjectQueue, OnQueueActive, OnQueueCompleted, OnQueueFailed, Process, Processor } from '@nestjs/bull';
import { Job, Queue } from 'bull';
import { Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CallingService } from '../calling/calling.service';
import { BillingService } from '../billing/billing.service';
import {
  CONCURRENCY_RETRY_MS, DEFAULT_CALL_END_HOUR, DEFAULT_CALL_START_HOUR, DEFAULT_MAX_CONCURRENT_CALLS,
  DIAL_JOB_OPTS, JOBS, QUEUES,
} from './queue.constants';
import { DialJobData } from './queue.types';

/**
 * Works the `calling` queue: one job per lead to dial. Enforces the calling
 * window, the tenant's plan quota and the per-campaign concurrency ceiling
 * before handing the dial to CallingService.
 */
@Processor(QUEUES.calling)
export class CallingQueueProcessor {
  private readonly logger = new Logger(CallingQueueProcessor.name);

  constructor(
    @InjectQueue(QUEUES.calling) private readonly callingQueue: Queue,
    private readonly callingService: CallingService,
    private readonly billingService: BillingService,
    // Optional so the processor still builds in tests that do not provide it;
    // the window then falls back to the defaults in queue.constants.ts.
    @Optional() private readonly config?: ConfigService,
  ) {}

  /**
   * Wall-clock hour and minute in `timeZone`. Cloud servers run on UTC, so
   * judging the window by the server clock moved a 10 a.m. Karachi call to
   * "tomorrow" (it was 5 a.m. UTC). CALL_TIMEZONE fixes the region.
   */
  static clockIn(timeZone: string, now = new Date()): { hour: number; minute: number } {
    try {
      const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
        .formatToParts(now);
      const hour = Number(parts.find(p => p.type === 'hour')?.value);
      const minute = Number(parts.find(p => p.type === 'minute')?.value);
      if (Number.isFinite(hour) && Number.isFinite(minute)) return { hour: hour % 24, minute };
    } catch { /* unknown zone: fall back to the server clock */ }
    return { hour: now.getHours(), minute: now.getMinutes() };
  }

  /** Milliseconds until the next calling window opens, in `timeZone`. */
  static msUntilWindow(startHour: number, timeZone: string, now = new Date()): number {
    const { hour, minute } = CallingQueueProcessor.clockIn(timeZone, now);
    let hoursAhead = startHour - hour;
    // At or past today's start (i.e. after the end of the window): tomorrow.
    if (hoursAhead <= 0) hoursAhead += 24;
    const ms = hoursAhead * 3_600_000 - minute * 60_000 - now.getSeconds() * 1000;
    return Math.max(ms, 60_000);
  }

  /** Re-queue this job to run later instead of dropping it. */
  private async reschedule(job: Job<DialJobData>, delay: number) {
    await this.callingQueue.add(JOBS.dialLead, job.data, {
      delay,
      attempts: job.opts.attempts ?? DIAL_JOB_OPTS.attempts,
      backoff: job.opts.backoff ?? DIAL_JOB_OPTS.backoff,
      removeOnComplete: true,
    });
  }

  @Process({ name: JOBS.dialLead, concurrency: DEFAULT_MAX_CONCURRENT_CALLS })
  async processDial(job: Job<DialJobData>) {
    const { leadId, phoneNumber, campaignId, userId, settings } = job.data;

    // ── Calling hours ─────────────────────────────────────────────────────────
    // Previously this returned `{ skipped: true }`, and because jobs are added
    // with removeOnComplete the lead was then silently dropped and never called.
    const startHour = settings?.callStartHour ?? this.config?.get<number>('CALL_START_HOUR') ?? DEFAULT_CALL_START_HOUR;
    const endHour = settings?.callEndHour ?? this.config?.get<number>('CALL_END_HOUR') ?? DEFAULT_CALL_END_HOUR;
    const timeZone = this.config?.get<string>('CALL_TIMEZONE') || 'Asia/Karachi';
    const { hour } = CallingQueueProcessor.clockIn(timeZone);
    if (hour < startHour || hour >= endHour) {
      const delay = CallingQueueProcessor.msUntilWindow(startHour, timeZone);
      this.logger.log(`Outside calling hours (${hour}h ${timeZone}, window ${startHour}-${endHour}) - rescheduling ${phoneNumber} in ${Math.round(delay / 60000)}min`);
      await this.reschedule(job, delay);
      return { rescheduled: true, reason: 'outside_hours', delay };
    }

    // ── Plan limits ───────────────────────────────────────────────────────────
    // Enforced here rather than at campaign start, so a plan that runs out
    // mid-campaign stops dialling instead of blowing through its quota.
    if (userId && !(await this.billingService.canMakeCall(userId))) {
      this.logger.warn(`Call quota exhausted for user ${userId} - dropping remaining dials`);
      return { skipped: true, reason: 'quota_exceeded' };
    }

    // ── Concurrency ceiling ───────────────────────────────────────────────────
    // The @Process concurrency is a fixed compile-time value; this honours the
    // per-campaign maxConcurrentCalls setting on top of it.
    const maxConcurrent = settings?.maxConcurrentCalls || DEFAULT_MAX_CONCURRENT_CALLS;
    if (this.callingService.getActiveCallCount() >= maxConcurrent) {
      this.logger.debug(`At concurrency ceiling (${maxConcurrent}) - deferring ${phoneNumber}`);
      await this.reschedule(job, CONCURRENCY_RETRY_MS);
      return { rescheduled: true, reason: 'at_capacity' };
    }

    try {
      // ── Per-lead script ─────────────────────────────────────────────────────
      // Research this lead and have the LLM write how to call them, from the
      // tenant's onboarding profile. Done here — after the hours/quota/capacity
      // checks — so no script is written for a dial that is then deferred.
      // A null script (LLM down) still dials; the agent then works from the
      // business profile alone.
      const script = userId ? await this.callingService.prepareCallScript(userId, leadId, settings) : null;

      const callSid = await this.callingService.initiateCall(leadId, phoneNumber, campaignId, {
        userId,
        phoneNumberId: settings?.phoneNumberId,
        script,
      });
      if (userId) await this.billingService.incrementCallCount(userId);
      return { callSid, status: 'initiated' };
    } catch (err) {
      this.logger.error(`Failed to dial ${phoneNumber}: ${err.message}`);
      throw err;
    }
  }

  @OnQueueActive() onActive(job: Job) { this.logger.debug(`Dialing ${job.data.phoneNumber}`); }
  @OnQueueCompleted() onCompleted(job: Job) { this.logger.debug(`Call job ${job.id} complete`); }
  @OnQueueFailed() onFailed(job: Job, err: Error) { this.logger.error(`Call job ${job.id} failed: ${err.message}`); }
}
