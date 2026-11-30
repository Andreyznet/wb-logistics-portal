package ru.rostprom.marshrut;

/** One warning after a continuous minute of failures; brief outages stay silent. */
final class ConnectionIncident {
    long since; boolean notified;
    ConnectionIncident(long since,boolean notified){this.since=since;this.notified=notified;}
    boolean failure(long now){
        if(since==0||since>now){since=now;notified=false;}
        if(!notified&&now-since>=60000){notified=true;return true;}
        return false;
    }
    boolean recovered(){boolean announce=notified;since=0;notified=false;return announce;}
}
