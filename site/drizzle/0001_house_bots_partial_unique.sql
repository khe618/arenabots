ALTER TABLE "bots" DROP CONSTRAINT "bots_user_env_unique";--> statement-breakpoint
CREATE UNIQUE INDEX "bots_user_env_unique" ON "bots" USING btree ("user_id","env") WHERE "bots"."is_house" = false;--> statement-breakpoint
CREATE UNIQUE INDEX "bots_env_house_ref_unique" ON "bots" USING btree ("env","house_ref") WHERE "bots"."is_house" = true;