-- Who sent the transaction that created each org (Olympix BugPoCer finding 5.2.3).
-- MandateFactory.createMandate is open to anyone and takes the owner as a plain argument, so the `owner`
-- column alone does not show that the owner asked for the org.
-- `creator` is the lower-case sender of the creating transaction when it went straight to the factory,
-- 'indirect' when another contract called the factory, and NULL until the indexer has looked it up.
ALTER TABLE chain_orgs ADD COLUMN creator TEXT;
