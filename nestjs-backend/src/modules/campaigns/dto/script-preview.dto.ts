import { IsObject, IsOptional, IsUUID } from 'class-validator';
import type { CampaignScript } from '../../ai/ai.types';

/** POST /campaigns/script-preview: write the AI call script for one lead, without dialling. */
export class ScriptPreviewDto {
  @IsUUID(undefined, { message: 'Choose a lead to preview the script for' })
  leadId: string;

  /**
   * The campaign script as currently shown in the wizard (possibly edited and
   * not yet saved), so the preview reflects the user's edits.
   */
  @IsOptional() @IsObject()
  callScript?: CampaignScript;
}
