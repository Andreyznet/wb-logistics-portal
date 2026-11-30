package ru.rostprom.marshrut;
import org.junit.Test;
import static org.junit.Assert.*;
public class ConnectionIncidentTest {
    @Test public void briefOutageIsSilent(){ConnectionIncident s=new ConnectionIncident(0,false);assertFalse(s.failure(1000));assertFalse(s.failure(60999));assertFalse(s.recovered());assertEquals(0,s.since);}
    @Test public void sustainedOutageWarnsOnceAndRecoveryIsPaired(){ConnectionIncident s=new ConnectionIncident(0,false);assertFalse(s.failure(1000));assertTrue(s.failure(61000));assertFalse(s.failure(121000));assertTrue(s.recovered());assertFalse(s.recovered());assertFalse(s.failure(200000));}
    @Test public void restartPreservesIncidentAndDeduplication(){ConnectionIncident s=new ConnectionIncident(1000,false);assertTrue(s.failure(61000));ConnectionIncident restarted=new ConnectionIncident(s.since,s.notified);assertFalse(restarted.failure(100000));assertTrue(restarted.recovered());}
}
