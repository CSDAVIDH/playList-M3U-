CREATE FUNCTION pg_temp.expect_rejected(statement text, expected text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE actual text;
BEGIN
  BEGIN
    EXECUTE statement;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS actual = RETURNED_SQLSTATE;
    IF actual = expected THEN RETURN; END IF;
    RAISE EXCEPTION 'SQLSTATE inesperado: %, esperado %', actual, expected;
  END;
  RAISE EXCEPTION 'Se aceptó una operación que debía fallar con %', expected;
END $$;

INSERT INTO stations (id,kind,name,name_search,sort_key,sort_prefix,enabled,geography_key,geography_version,created_at,updated_at)
VALUES
 ('00000000-0000-0000-0000-000000000001','tv','A','a','\x61','\x61',true,'CL','1',now(),now()),
 ('00000000-0000-0000-0000-000000000002','radio','B','b','\x62','\x62',true,'CL','1',now(),now());
INSERT INTO stream_urls (id,original_url,normalized_url,normalization_version,normalized_digest,protocol,created_at,updated_at)
VALUES
 ('00000000-0000-0000-0000-000000000101','https://example.invalid/1','https://example.invalid/1','1',digest('https://example.invalid/1','sha256'),'https',now(),now()),
 ('00000000-0000-0000-0000-000000000102','https://example.invalid/2','https://example.invalid/2','1',digest('https://example.invalid/2','sha256'),'https',now(),now());
INSERT INTO station_streams (station_id,stream_url_id,preference_order,is_primary,enabled,created_at,updated_at)
VALUES
 ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000101',0,true,true,now(),now()),
 ('00000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000101',0,true,true,now(),now()),
 ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000102',1,false,true,now(),now());
SET CONSTRAINTS ALL IMMEDIATE;
SET CONSTRAINTS ALL DEFERRED;

INSERT INTO playback_attempts VALUES
 ('00000000-0000-0000-0000-000000000201','00000000-0000-0000-0000-000000000301','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000101',now()),
 ('00000000-0000-0000-0000-000000000202','00000000-0000-0000-0000-000000000302','00000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000101',now());
INSERT INTO playback_observations
 (id,attempt_id,station_id,stream_url_id,revision,observer_kind,playback_start_result,playback_continuity_result,video_image_result,human_audible_result,created_at)
VALUES
 ('00000000-0000-0000-0000-000000000401','00000000-0000-0000-0000-000000000201','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000101',1,'automated','not_tested','not_tested','not_tested','not_tested',now()),
 ('00000000-0000-0000-0000-000000000402','00000000-0000-0000-0000-000000000202','00000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000101',1,'automated','not_tested','not_tested','not_tested','not_tested',now()),
 ('00000000-0000-0000-0000-000000000403','00000000-0000-0000-0000-000000000201','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000101',2,'human','not_tested','not_tested','not_tested','not_tested',now());
INSERT INTO authorization_assessments (id,station_id,stream_url_id,coverage,decision,scope,created_at)
VALUES
 ('00000000-0000-0000-0000-000000000501','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000101','stream','unverified','test',now()),
 ('00000000-0000-0000-0000-000000000502','00000000-0000-0000-0000-000000000002',NULL,'station','unverified','test',now()),
 ('00000000-0000-0000-0000-000000000503','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000102','stream','unverified','test',now());

INSERT INTO url_fingerprints (id,digest,namespace,stream_url_id,created_at)
VALUES
 ('00000000-0000-0000-0000-000000000601','\x01','test','00000000-0000-0000-0000-000000000101',now()),
 ('00000000-0000-0000-0000-000000000602','\x02','test',NULL,now()),
 ('00000000-0000-0000-0000-000000000603','\x03','test','00000000-0000-0000-0000-000000000102',now());
INSERT INTO audit_runs (id,state) VALUES ('00000000-0000-0000-0000-000000000701','completed');
INSERT INTO audit_work_items (id,run_id,fingerprint_id,stream_url_id,state,created_at,updated_at)
VALUES
 ('00000000-0000-0000-0000-000000000801','00000000-0000-0000-0000-000000000701','00000000-0000-0000-0000-000000000601','00000000-0000-0000-0000-000000000101','done',now(),now()),
 ('00000000-0000-0000-0000-000000000802','00000000-0000-0000-0000-000000000701','00000000-0000-0000-0000-000000000602',NULL,'blocked_missing_url',now(),now()),
 ('00000000-0000-0000-0000-000000000803','00000000-0000-0000-0000-000000000701','00000000-0000-0000-0000-000000000603','00000000-0000-0000-0000-000000000102','done',now(),now());
INSERT INTO audit_results (id,work_item_id,stream_url_id,attempt_no,connection_result,manifest_result,segment_result,created_at)
VALUES
 ('00000000-0000-0000-0000-000000000901','00000000-0000-0000-0000-000000000801','00000000-0000-0000-0000-000000000101',1,'passed','not_tested','not_tested',now()),
 ('00000000-0000-0000-0000-000000000902','00000000-0000-0000-0000-000000000802',NULL,1,'not_tested','not_tested','not_tested',now()),
 ('00000000-0000-0000-0000-000000000903','00000000-0000-0000-0000-000000000803','00000000-0000-0000-0000-000000000102',1,'passed','not_tested','not_tested',now());

INSERT INTO station_status_events
 (id,station_id,stream_url_id,to_status,reason_code,policy_version,playback_observation_id,audit_result_id,authorization_assessment_id,authorization_coverage,authorization_stream_url_id,occurred_at,actor)
VALUES
 ('00000000-0000-0000-0000-000000001001','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000101','pending','test','test','00000000-0000-0000-0000-000000000401','00000000-0000-0000-0000-000000000901','00000000-0000-0000-0000-000000000501','stream','00000000-0000-0000-0000-000000000101',now(),'test'),
 ('00000000-0000-0000-0000-000000001002','00000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000101','pending','test','test','00000000-0000-0000-0000-000000000402','00000000-0000-0000-0000-000000000901','00000000-0000-0000-0000-000000000502','station',NULL,now(),'test');

INSERT INTO sources (id,legacy_key,created_at,updated_at)
VALUES ('00000000-0000-0000-0000-000000001201','test-source',now(),now());
INSERT INTO source_snapshots (id,source_id,captured_at,parser_version,entry_count,created_at)
VALUES ('00000000-0000-0000-0000-000000001202','00000000-0000-0000-0000-000000001201',now(),'test',1,now());
INSERT INTO source_entries (id,source_id,snapshot_id,ordinal,content_type,created_at)
VALUES ('00000000-0000-0000-0000-000000001203','00000000-0000-0000-0000-000000001201','00000000-0000-0000-0000-000000001202',0,'tv',now());
INSERT INTO station_sources (station_id,source_id,created_at)
VALUES ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000001201',now());
INSERT INTO entry_station_links (entry_id,station_id,method,decision)
VALUES ('00000000-0000-0000-0000-000000001203','00000000-0000-0000-0000-000000000001','manual','review');
SELECT pg_temp.expect_rejected($sql$
 INSERT INTO provenance_claims (id,station_id,source_id,entry_id,origin,created_at)
 VALUES ('00000000-0000-0000-0000-000000001204','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000001201','00000000-0000-0000-0000-000000001203','entry',now())
$sql$,'23514');
UPDATE entry_station_links SET decision='confirmed'
WHERE entry_id='00000000-0000-0000-0000-000000001203' AND station_id='00000000-0000-0000-0000-000000000001';
INSERT INTO provenance_claims (id,station_id,source_id,entry_id,origin,created_at)
VALUES ('00000000-0000-0000-0000-000000001204','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000001201','00000000-0000-0000-0000-000000001203','entry',now());
SELECT pg_temp.expect_rejected($sql$
 UPDATE entry_station_links SET decision='review'
 WHERE entry_id='00000000-0000-0000-0000-000000001203' AND station_id='00000000-0000-0000-0000-000000000001'
$sql$,'23514');

SELECT pg_temp.expect_rejected($sql$
 INSERT INTO playback_observations
 (id,attempt_id,station_id,stream_url_id,revision,observer_kind,playback_start_result,playback_continuity_result,video_image_result,human_audible_result,created_at)
 VALUES ('00000000-0000-0000-0000-000000001101','00000000-0000-0000-0000-000000000201','00000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000101',3,'automated','not_tested','not_tested','not_tested','not_tested',now())
$sql$,'23503');
SELECT pg_temp.expect_rejected($sql$
 INSERT INTO stations (id,kind,name,name_search,sort_key,sort_prefix,enabled,status,geography_key,geography_version,created_at,updated_at)
 VALUES ('00000000-0000-0000-0000-000000001118','tv','C','c','\x63','\x63',true,'active','CL','1',now(),now())
$sql$,'23514');
SELECT pg_temp.expect_rejected($sql$
 INSERT INTO playback_observations
 (id,attempt_id,station_id,stream_url_id,revision,observer_kind,playback_start_result,playback_continuity_result,video_image_result,human_audible_result,created_at)
 VALUES ('00000000-0000-0000-0000-000000001114','00000000-0000-0000-0000-000000000201','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000102',3,'automated','not_tested','not_tested','not_tested','not_tested',now())
$sql$,'23503');
SELECT pg_temp.expect_rejected($sql$
 INSERT INTO playback_observations
 (id,attempt_id,station_id,stream_url_id,revision,observer_kind,playback_start_result,playback_continuity_result,video_image_result,human_audible_result,created_at)
 VALUES ('00000000-0000-0000-0000-000000001115','00000000-0000-0000-0000-000000000201',NULL,'00000000-0000-0000-0000-000000000101',3,'automated','not_tested','not_tested','not_tested','not_tested',now())
$sql$,'23502');
SELECT pg_temp.expect_rejected($sql$
 INSERT INTO station_status_events
 (id,station_id,stream_url_id,to_status,reason_code,policy_version,playback_observation_id,occurred_at,actor)
 VALUES ('00000000-0000-0000-0000-000000001102','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000101','pending','test','test','00000000-0000-0000-0000-000000000402',now(),'test')
$sql$,'23503');
SELECT pg_temp.expect_rejected($sql$
 INSERT INTO station_status_events
 (id,station_id,stream_url_id,to_status,reason_code,policy_version,authorization_assessment_id,authorization_coverage,occurred_at,actor)
 VALUES ('00000000-0000-0000-0000-000000001103','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000101','pending','test','test','00000000-0000-0000-0000-000000000502','station',now(),'test')
$sql$,'23503');
SELECT pg_temp.expect_rejected($sql$
 INSERT INTO station_status_events
 (id,station_id,stream_url_id,to_status,reason_code,policy_version,authorization_assessment_id,authorization_coverage,authorization_stream_url_id,occurred_at,actor)
 VALUES ('00000000-0000-0000-0000-000000001104','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000101','pending','test','test','00000000-0000-0000-0000-000000000503','stream','00000000-0000-0000-0000-000000000101',now(),'test')
$sql$,'23503');
SELECT pg_temp.expect_rejected($sql$
 INSERT INTO station_status_events
 (id,station_id,to_status,reason_code,policy_version,playback_observation_id,occurred_at,actor)
 VALUES ('00000000-0000-0000-0000-000000001105','00000000-0000-0000-0000-000000000001','pending','test','test','00000000-0000-0000-0000-000000000401',now(),'test')
$sql$,'23514');
SELECT pg_temp.expect_rejected($sql$
 INSERT INTO authorization_assessments (id,station_id,coverage,decision,scope,created_at)
 VALUES ('00000000-0000-0000-0000-000000001116','00000000-0000-0000-0000-000000000001','stream','unverified','test',now())
$sql$,'23514');
SELECT pg_temp.expect_rejected($sql$
 INSERT INTO station_status_events
 (id,station_id,to_status,reason_code,policy_version,audit_result_id,occurred_at,actor)
 VALUES ('00000000-0000-0000-0000-000000001117','00000000-0000-0000-0000-000000000001','pending','test','test','00000000-0000-0000-0000-000000000901',now(),'test')
$sql$,'23514');
SELECT pg_temp.expect_rejected($sql$
 INSERT INTO station_status_events
 (id,station_id,stream_url_id,to_status,reason_code,policy_version,authorization_assessment_id,authorization_coverage,occurred_at,actor)
 VALUES ('00000000-0000-0000-0000-000000001106','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000101','pending','test','test','00000000-0000-0000-0000-000000000501',NULL,now(),'test')
$sql$,'23514');
SELECT pg_temp.expect_rejected($sql$
 INSERT INTO station_status_events
 (id,station_id,stream_url_id,to_status,reason_code,policy_version,audit_result_id,occurred_at,actor)
 VALUES ('00000000-0000-0000-0000-000000001107','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000101','pending','test','test','00000000-0000-0000-0000-000000000902',now(),'test')
$sql$,'23503');
SELECT pg_temp.expect_rejected($sql$
 INSERT INTO station_status_events
 (id,station_id,stream_url_id,to_status,reason_code,policy_version,audit_result_id,occurred_at,actor)
 VALUES ('00000000-0000-0000-0000-000000001119','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000101','pending','test','test','00000000-0000-0000-0000-000000000903',now(),'test')
$sql$,'23503');
SELECT pg_temp.expect_rejected($sql$
 INSERT INTO playback_attempts VALUES ('00000000-0000-0000-0000-000000001108','00000000-0000-0000-0000-000000000301','00000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000101',now())
$sql$,'23505');
SELECT pg_temp.expect_rejected($sql$
 INSERT INTO playback_observations
 (id,attempt_id,station_id,stream_url_id,revision,observer_kind,playback_start_result,playback_continuity_result,video_image_result,human_audible_result,created_at)
 VALUES ('00000000-0000-0000-0000-000000001109','00000000-0000-0000-0000-000000000201','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000101',1,'automated','not_tested','not_tested','not_tested','not_tested',now())
$sql$,'23505');
SELECT pg_temp.expect_rejected($sql$
 UPDATE playback_observations SET revision=3 WHERE id='00000000-0000-0000-0000-000000000401'
$sql$,'55000');
SELECT pg_temp.expect_rejected($sql$
 INSERT INTO playback_observations
 (id,attempt_id,station_id,stream_url_id,revision,observer_kind,playback_start_result,playback_continuity_result,video_image_result,human_audible_result,created_at)
 VALUES ('00000000-0000-0000-0000-000000001113','00000000-0000-0000-0000-000000000201','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000101',3,'automated','not_tested','not_tested','not_tested','passed',now())
$sql$,'23514');
SELECT pg_temp.expect_rejected($sql$
 UPDATE station_streams SET is_primary=true WHERE station_id='00000000-0000-0000-0000-000000000001'
 AND stream_url_id='00000000-0000-0000-0000-000000000102'
$sql$,'23505');
SELECT pg_temp.expect_rejected($sql$
 INSERT INTO stream_urls (id,original_url,normalized_url,normalization_version,normalized_digest,protocol,created_at,updated_at)
 VALUES ('00000000-0000-0000-0000-000000001110','https://example.invalid/1','https://example.invalid/1','1',digest('https://example.invalid/1','sha256'),'https',now(),now())
$sql$,'23505');
INSERT INTO playback_attempts VALUES
 ('00000000-0000-0000-0000-000000001111','00000000-0000-0000-0000-000000001112','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000101',now());
DO $$
BEGIN
  BEGIN
    UPDATE station_streams SET is_primary=false
      WHERE station_id='00000000-0000-0000-0000-000000000001'
        AND stream_url_id='00000000-0000-0000-0000-000000000101';
    SET CONSTRAINTS ALL IMMEDIATE;
    RAISE EXCEPTION 'Se aceptó una estación sin URL principal';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $$;
DO $$
BEGIN
  IF (SELECT count(*) FROM playback_observations WHERE attempt_id='00000000-0000-0000-0000-000000000201') <> 2
     OR (SELECT count(*) FROM stations WHERE status <> 'pending') <> 0 THEN
    RAISE EXCEPTION 'Historial o estados incorrectos';
  END IF;
END $$;
