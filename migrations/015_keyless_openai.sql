-- 015_keyless_openai: keyless sign-in for ChatGPT (the OpenAI API) as well as Claude.
--
-- OpenAI's workload identity federation takes two identifiers an admin copies
-- from the OpenAI Platform: the Workload Identity Provider and the service
-- account. As with Claude's, neither is a secret: OpenAI honours them only
-- together with an identity token the company's own machine gets from the
-- company's own identity provider.

alter table vendor_federation drop constraint vendor_federation_vendor_check;
alter table vendor_federation add constraint vendor_federation_vendor_check check (vendor in ('anthropic', 'openai'));
alter table vendor_federation alter column organization_id set default '';
alter table vendor_federation alter column federation_rule_id set default '';
alter table vendor_federation add column identity_provider_id text not null default '';
