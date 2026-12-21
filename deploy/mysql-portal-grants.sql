-- Lets the admin portal show "Ghost Gallery vault link: yes/no" when an admin is about to delete someone
-- (the impact() function in ghost-admin/api/users.php, see docs/INSTALL.md step 6). Column-level and read-only.
--   docker exec -i ghost-mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD"' < deploy/mysql-portal-grants.sql
GRANT SELECT (user_id) ON ghost_gallery.vault_links TO 'ghost_admin'@'%';
FLUSH PRIVILEGES;
