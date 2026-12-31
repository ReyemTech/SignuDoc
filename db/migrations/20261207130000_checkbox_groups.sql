-- Checkboxes can be grouped, like radio buttons: the boxes that belong
-- together share a `group_id`. A group carries a rule for how many of its
-- boxes the signer must tick: at least, at most or exactly `selection_count`
-- of them, or all of them. Every box of a group holds the same rule.

alter table public.fields
  add column if not exists selection_rule text,
  add column if not exists selection_count smallint;

alter table public.fields
  drop constraint if exists fields_group_only_on_radios;

alter table public.fields
  drop constraint if exists fields_group_only_on_choices;

alter table public.fields
  add constraint fields_group_only_on_choices check (
    (type <> 'radio' or group_id is not null)
    and (group_id is null or type in ('radio', 'checkbox'))
  );

alter table public.fields
  drop constraint if exists fields_selection_rule_only_on_checkbox_groups;

alter table public.fields
  add constraint fields_selection_rule_only_on_checkbox_groups check (
    (selection_rule is not null) = (type = 'checkbox' and group_id is not null)
    and (
      selection_rule is null
      or selection_rule in ('at_least', 'at_most', 'exactly', 'all')
    )
    and (
      case
        when selection_rule is null or selection_rule = 'all'
          then selection_count is null
        else selection_count is not null and selection_count between 1 and 20
      end
    )
  );
