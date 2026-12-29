-- Ghost-Gallery accounts: run once as MySQL root after deploy/mysql-setup.sql (safe to run again).
--   docker exec -i ghost-mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD"' < ~/docker/ghost-gallery/deploy/sql/gallery-hub.sql
--
-- 1. Lets the API make and upgrade its own tables in ghost_gallery (accounts, sign-ins, link requests, …) when it starts.
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES ON ghost_gallery.* TO 'ghost_gallery'@'%';
GRANT SELECT (id), REFERENCES ON ghost_hub.users TO 'ghost_gallery'@'%';

-- 2. A read-only view of Ghost-Hub accounts, so the gallery can check them without a hub session: the name rule (no Ghost-Gallery
--    account takes a Ghost-Hub username), status checks every minute (deleted, disabled, switched off for the gallery, or a new
--    password logs devices out) and fewer hub calls. pw_sig changes when the password does and is useless for guessing it.
--    No password hash, email address or real name leaves ghost_hub.
CREATE OR REPLACE SQL SECURITY DEFINER VIEW ghost_hub.ghost_gallery_users AS
  SELECT u.id, u.username,
         (u.password_hash LIKE '!%') AS disabled,
         (u.password_hash = '')      AS guest,
         SHA2(u.password_hash, 256)  AS pw_sig,
         u.is_admin,
         EXISTS(SELECT 1 FROM ghost_hub.service_access a WHERE a.user_id = u.id AND a.svc_key = 'gallery') AS blocked
  FROM ghost_hub.users u;
GRANT SELECT ON ghost_hub.ghost_gallery_users TO 'ghost_gallery'@'%';
FLUSH PRIVILEGES;
