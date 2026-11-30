package ru.rostprom.marshrut;
import org.junit.Test;
import static org.junit.Assert.*;
public class AlertSoundPolicyTest {
    @Test public void finalWindowIsAlwaysSilent(){assertNull(AlertSoundPolicy.choose(true,true,"classic-alarm","error-buzzer"));assertNull(AlertSoundPolicy.choose(true,false,"classic-alarm","error-buzzer"));}
    @Test public void errorAndSuccessUseIndependentPreferences(){assertEquals("error-buzzer",AlertSoundPolicy.choose(false,true,"classic-alarm","error-buzzer"));assertEquals("classic-alarm",AlertSoundPolicy.choose(false,false,"classic-alarm","error-buzzer"));}
}
