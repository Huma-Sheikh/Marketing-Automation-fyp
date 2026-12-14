import { IsObject, IsOptional, IsUUID } from 'class-validator';
import type { CampaignScript } from '../../ai/ai.types';

/**
 * POST /web-call/session. Every field is optional: with none, the agent talks
 * from the business profile alone, as a campaign without a script would.
 */
export class CreateWebCallDto {
  /** Test this saved campaign (its script, greeting and profile override). */
  @IsOptional() @IsUUID(undefined, { message: 'Choose a valid campaign' })
  campaignId?: string;

  /** Call "as" this lead: the AI researches them and tailors the script first, like the dialler. */
  @IsOptional() @IsUUID(undefined, { message: 'Choose a valid lead' })
  leadId?: string;

  /** An unsaved script from the campaign wizard; overrides the campaign's stored one. */
  @IsOptional() @IsObject()
  callScript?: CampaignScript;
}
