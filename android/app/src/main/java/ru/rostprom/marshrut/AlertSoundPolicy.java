package ru.rostprom.marshrut;
final class AlertSoundPolicy {
    static String choose(boolean manualRequired,boolean error,String successSound,String errorSound){return manualRequired?null:error?errorSound:successSound;}
}
