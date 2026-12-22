-- player-6 and player-7 are retired: the fleet is main plus player-2 to player-5.
-- The roster is what offers invites and picks players, so their rows have to go
-- with the containers. Server membership first: it is keyed by application id
-- and has no foreign key to the roster.
DELETE FROM "guild_bots"
WHERE "botClientId" IN (
  SELECT "clientId" FROM "player_bots" WHERE "label" IN ('player-6', 'player-7')
);

DELETE FROM "player_bots" WHERE "label" IN ('player-6', 'player-7');
