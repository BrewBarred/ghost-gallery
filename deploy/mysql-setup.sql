-- Ghost-Gallery database. Run once as root (docs/INSTALL.md step 3), then deploy/sql/gallery-hub.sql:
--   docker exec -i ghost-mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD"' < deploy/mysql-setup.sql
-- Before running: replace CHANGE_ME with the password you saved in ~/.ghost-secrets/db-ghost_gallery,
-- and check that ghost_hub.users.id is INT (run: SHOW CREATE TABLE ghost_hub.users\G). If it is INT UNSIGNED or BIGINT,
-- change the user_id column type below to match exactly, or MySQL refuses the foreign key. (The API's own tables, made when it
-- starts, look the type up by themselves.)

CREATE DATABASE IF NOT EXISTS ghost_gallery CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'ghost_gallery'@'%' IDENTIFIED BY 'CHANGE_ME';
-- CREATE, ALTER, INDEX and REFERENCES: the API makes and upgrades its own tables (accounts, sign-ins, …) when it starts.
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES ON ghost_gallery.* TO 'ghost_gallery'@'%';
-- Needed to create the foreign key to ghost_hub.users. Neither grant lets the gallery read names, hashes or emails.
GRANT SELECT (id), REFERENCES ON ghost_hub.users TO 'ghost_gallery'@'%';
FLUSH PRIVILEGES;

-- Which Ghost-Vault folder each person may use as a gallery source.
-- vault_path is relative to /mnt/ghost-vault/users on the host (e.g. 'Amy' for /mnt/ghost-vault/users/Amy).
-- A person without a row (or with enabled = 0) simply doesn't see Ghost-Vault in the gallery.
-- Deleting the person in the admin portal deletes their row (ON DELETE CASCADE).
CREATE TABLE IF NOT EXISTS ghost_gallery.vault_links (
  user_id    INT NOT NULL PRIMARY KEY,
  vault_path VARCHAR(255) NOT NULL,
  enabled    TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_vault_links_user FOREIGN KEY (user_id) REFERENCES ghost_hub.users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

-- Link someone (as root), e.g. the hub user "amy" to /mnt/ghost-vault/users/Amy:
--   INSERT INTO ghost_gallery.vault_links (user_id, vault_path)
--     SELECT id, 'Amy' FROM ghost_hub.users WHERE username = 'amy'
--     ON DUPLICATE KEY UPDATE vault_path = VALUES(vault_path), enabled = 1;
-- Turn it off again:
--   UPDATE ghost_gallery.vault_links SET enabled = 0 WHERE user_id = (SELECT id FROM ghost_hub.users WHERE username = 'amy');
