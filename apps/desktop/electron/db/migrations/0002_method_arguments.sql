ALTER TABLE `nodes` ADD `arguments` text DEFAULT '()' NOT NULL;
--> statement-breakpoint
-- Existing signatures were rendered as Type.Method(parameter types).
-- Top-level entry points instead used a descriptive '(top-level)' suffix.
UPDATE `nodes` SET `arguments` = CASE
  WHEN `kind` = 'entry_point' THEN '(string[])'
  WHEN instr(`display_name`, '(') > 0 AND substr(`display_name`, -1) = ')'
    THEN substr(`display_name`, instr(`display_name`, '('))
  ELSE '()'
END;
--> statement-breakpoint
UPDATE `nodes` SET `data` = json_set(`data`, '$.name', `name`, '$.arguments', `arguments`);
