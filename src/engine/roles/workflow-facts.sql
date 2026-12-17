-- Run as migration owner on isolated runtime databases. The host resolves
-- grants before narrowing to engine_reader. Preserve the original grantee.
alter policy host_facts on resource using (
  kind in ('Basic','Device','Group','Practitioner','Questionnaire','Task',
           'QuestionnaireResponse','Communication','Provenance')
  or (scope='public' and kind='Organization')
  or (scope='authority' and kind='PractitionerRole')
);
alter policy host_facts on revision using (
  split_part(key,'/',1) in ('Basic','Device','Group','Practitioner','Questionnaire','Task',
           'QuestionnaireResponse','Communication','Provenance')
  or (scope='public' and split_part(key,'/',1)='Organization')
  or (scope='authority' and split_part(key,'/',1)='PractitionerRole')
);
alter policy host_facts on indexed_term using (
  slot=(select active from index_state) and (
    scope<>'authority'
    or (code='subject' and key like 'Basic/%')
    or (code='practitioner' and key like 'PractitionerRole/%')
    or (code='member' and key like 'Group/%')
    or (code='code' and key like 'Basic/%' and value='read')
  )
);
