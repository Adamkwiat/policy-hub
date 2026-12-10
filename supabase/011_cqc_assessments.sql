-- Policy Hub — read CQC's newer single assessment framework assessments too
-- Run this in the Supabase SQL Editor, in the Policy Hub project, after 010.
-- Since late 2023 CQC records GP assessments in each location's "assessment" data instead
-- of as a full report, so their text is saved with the row when the location is checked.

alter table cqc_reports add column if not exists source text not null default 'report'
  check (source in ('report', 'assessment'));
alter table cqc_reports add column if not exists source_text text;
