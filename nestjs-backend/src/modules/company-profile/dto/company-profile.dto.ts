import { Transform } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsOptional, IsString, MaxLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** Trim every entry and drop blanks, so ["  SEO ", ""] is stored as ["SEO"]. */
const cleanList = ({ value }: { value: unknown }) =>
  Array.isArray(value)
    ? value.map(v => (typeof v === 'string' ? v.trim() : v)).filter(v => v !== '' && v != null)
    : value;

/**
 * PUT /company-profile. Every field is optional so each onboarding step can
 * save just its own fields; a field that is sent replaces the stored value,
 * one that is omitted is left alone. Required-ness is checked when onboarding
 * is completed (POST /company-profile/complete), not here.
 */
export class UpdateCompanyProfileDto {
  @IsOptional() @Transform(trim) @IsString() @MaxLength(120) name?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(120) industry?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(300) website?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(1000) description?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(500) target_customers?: string;

  @IsOptional() @Transform(cleanList) @IsArray() @ArrayMaxSize(20)
  @IsString({ each: true }) @MaxLength(200, { each: true })
  services?: string[];

  @IsOptional() @Transform(cleanList) @IsArray() @ArrayMaxSize(20)
  @IsString({ each: true }) @MaxLength(200, { each: true })
  not_services?: string[];

  @IsOptional() @Transform(cleanList) @IsArray() @ArrayMaxSize(10)
  @IsString({ each: true }) @MaxLength(200, { each: true })
  value_props?: string[];

  @IsOptional() @Transform(trim) @IsString() @MaxLength(300) pricing?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(500) proof?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(60) agent_name?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(300) cta?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(60) tone?: string;

  @IsOptional() @Transform(cleanList) @IsArray() @ArrayMaxSize(20)
  @IsString({ each: true }) @MaxLength(200, { each: true })
  must_not_say?: string[];

  @IsOptional() @Transform(trim) @IsString() @MaxLength(1000) extra?: string;
}
